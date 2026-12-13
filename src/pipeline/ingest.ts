import { DEAL_STAGES, HeuristicExtractor, type Extraction, type Extractor } from "../ai/extractor.js";
import { CrmStore, FREE_EMAIL_DOMAINS, emailDomain, type Contact } from "../crm/store.js";

/** 모든 수집 채널(Gmail, Calendar, 녹취, 대화 기록)이 공통으로 넘기는 원본 활동 */
export interface RawActivity {
  source: string;               // gmail | gcal | recording | mcp | seed
  externalId: string;           // 채널 안에서의 고유 ID (중복 수집 방지)
  type: "email" | "meeting" | "call" | "note";
  occurredAt: string;           // ISO 시각
  subject?: string;
  text: string;
  participants: { name?: string; email?: string; phone?: string }[];
  /** 담당자가 직접 지목한 회사 (대화 기록 등) */
  companyHint?: string;
  /** 메일 방향. 없으면 첫 참여자(보낸 사람)가 우리 쪽인지로 판단 */
  direction?: "inbound" | "outbound";
}

export interface IngestResult {
  status: "created" | "duplicate" | "skipped";
  reason?: string;
  activityId?: string;
  companyId?: string | null;
  dealId?: string | null;
  contactIds?: string[];
  taskIds?: string[];
  suggestionIds?: string[];
  extraction?: Extraction;
}

export interface PipelineOptions {
  /** 우리 회사 도메인. 이 도메인끼리만 오간 활동은 영업 활동이 아니므로 제외 */
  internalDomains?: string[];
  /** 영업 담당자 본인의 이메일 (참여자에서 제외) */
  ownerEmails?: string[];
  ownerName?: string;
}

const AUTOMATED_SENDER = /^(no-?reply|do-?not-?reply|notifications?|mailer-daemon|newsletter|news|marketing|alerts?)@/i;
const STAGE_ORDER = Object.fromEntries(DEAL_STAGES.map((s, i) => [s, i])) as Record<string, number>;

export class IngestPipeline {
  private internal: Set<string>;
  private owners: Set<string>;
  constructor(
    readonly store: CrmStore,
    readonly extractor: Extractor,
    readonly opts: PipelineOptions = {},
  ) {
    this.internal = new Set((opts.internalDomains ?? []).map((d) => d.toLowerCase()));
    this.owners = new Set((opts.ownerEmails ?? []).map((e) => e.toLowerCase()));
  }

  private isInternal(email?: string) {
    if (!email) return false;
    const e = email.toLowerCase();
    return this.owners.has(e) || this.internal.has(emailDomain(e) ?? "");
  }

  async ingest(raw: RawActivity): Promise<IngestResult> {
    // 1. 중복 제거
    const existing = await this.store.findActivity(raw.source, raw.externalId);
    if (existing) return { status: "duplicate", activityId: existing.id };

    // 2. 걸러내기: 자동 발송 메일, 사내끼리만 오간 활동
    const external = raw.participants.filter((p) => !this.isInternal(p.email));
    if (raw.participants.some((p) => p.email && AUTOMATED_SENDER.test(p.email))) {
      return { status: "skipped", reason: "automated_sender" };
    }
    if (raw.source !== "mcp" && raw.participants.length > 0 && external.length === 0) {
      return { status: "skipped", reason: "internal_only" };
    }

    // 3. AI 정리 (실패하면 규칙 기반으로라도 남긴다)
    const input = {
      type: raw.type, occurredAt: raw.occurredAt, subject: raw.subject, text: raw.text,
      participants: external, ownerName: this.opts.ownerName,
    };
    let extraction: Extraction;
    try {
      extraction = await this.extractor.extract(input);
    } catch (err) {
      console.error(`[abcrm] extractor ${this.extractor.name} failed, using heuristic:`, err);
      extraction = await new HeuristicExtractor().extract(input);
    }
    if (!extraction.is_sales_relevant && raw.source !== "mcp") {
      return { status: "skipped", reason: "not_sales_relevant", extraction };
    }

    // 4. 매칭: 사람 → 회사
    const people = mergePeople(external, extraction.people).filter((p) => !this.isInternal(p.email ?? undefined));
    const companyName = raw.companyHint ?? extraction.company_name ?? null;
    let companyId: string | null = null;
    const contacts: Contact[] = [];
    for (const p of people) {
      const domain = emailDomain(p.email);
      const corporate = domain && !FREE_EMAIL_DOMAINS.has(domain) ? domain : null;
      let cid: string | null = companyId;
      if (corporate) {
        const co: { id: string } = (await this.store.findCompanyByDomain(corporate)) ??
          (await this.store.createCompany({ name: p.company ?? (companyName && !companyId ? companyName : prettyDomain(corporate)), domain: corporate }));
        cid = co.id;
      } else if (p.company || companyName) {
        cid = (await this.resolveCompanyByName((p.company ?? companyName)!)).id;
      }
      companyId ??= cid;
      let contact =
        (p.email && (await this.store.findContactByEmail(p.email))) ||
        (p.phone && (await this.store.findContactByPhone(p.phone))) ||
        (!p.email && !p.phone && p.name && (await this.store.findContactByName(p.name))) ||
        null;
      if (contact) {
        await this.store.enrichContact(contact.id, { name: p.name, phone: p.phone, title: p.title, company_id: cid });
      } else if (p.email || p.phone || p.name) {
        contact = await this.store.createContact({ ...p, company_id: cid });
      }
      if (contact) contacts.push(contact);
    }
    if (!companyId && companyName) companyId = (await this.resolveCompanyByName(companyName)).id;

    // 5. 딜: 열린 딜에 붙이고, 변화는 제안으로 남긴다
    let dealId: string | null = null;
    const suggestionIds: string[] = [];
    const signal = extraction.deal_signal;
    if (companyId) {
      const open = await this.store.openDealForCompany(companyId);
      if (open) {
        dealId = open.id;
      } else if (signal) {
        const co = await this.store.getCompany(companyId);
        const deal = await this.store.createDeal({
          name: signal.deal_name ?? `${co?.name ?? "신규"} 거래`,
          company_id: companyId,
          stage: signal.stage ?? "lead",
          amount: signal.amount,
          close_date: signal.close_date,
        });
        dealId = deal.id;
      }
    }

    const activityId = await this.store.createActivity({
      type: raw.type, source: raw.source, external_id: raw.externalId, occurred_at: raw.occurredAt,
      subject: raw.subject, summary: extraction.summary, sentiment: extraction.sentiment, raw_text: raw.text,
      company_id: companyId, deal_id: dealId, contact_ids: contacts.map((c) => c.id),
      direction: raw.direction ?? (raw.type === "email" && raw.participants[0]?.email
        ? (this.isInternal(raw.participants[0].email) ? "outbound" : "inbound") : null),
    });
    if (dealId) {
      await this.store.touchDeal(dealId, raw.occurredAt);
      const deal = (await this.store.getDeal(dealId))!;
      if (signal) {
        const changes: [string, string | null][] = [];
        if (signal.stage && signal.stage !== deal.stage && STAGE_ORDER[signal.stage] !== undefined) changes.push(["stage", signal.stage]);
        if (signal.amount != null && Number(deal.amount) !== signal.amount) changes.push(["amount", String(signal.amount)]);
        if (signal.close_date && signal.close_date !== deal.close_date) changes.push(["close_date", signal.close_date]);
        for (const [field, value] of changes) {
          if (value == null) continue;
          const s = await this.store.addSuggestion({ deal_id: dealId, field, value, reason: signal.reason, source_activity_id: activityId });
          suggestionIds.push(s.id);
        }
      }
    }

    // 6. 후속 조치
    const taskIds: string[] = [];
    for (const t of extraction.tasks) {
      const task = await this.store.createTask({
        title: t.title, due_date: t.due_date, contact_id: contacts[0]?.id ?? null,
        company_id: companyId, deal_id: dealId, source_activity_id: activityId,
      });
      taskIds.push(task.id);
    }

    return {
      status: "created", activityId, companyId, dealId,
      contactIds: contacts.map((c) => c.id), taskIds, suggestionIds, extraction,
    };
  }

  private async resolveCompanyByName(name: string) {
    return (await this.store.findCompanyByName(name)) ?? (await this.store.createCompany({ name }));
  }
}

type Person = Extraction["people"][number];

/** 채널이 준 참여자 정보와 AI가 찾은 사람을 이메일·전화 기준으로 합친다 */
function mergePeople(participants: RawActivity["participants"], extracted: Person[]): Person[] {
  const out: Person[] = participants.map((p) => ({
    name: p.name ?? null, email: p.email?.toLowerCase() ?? null, phone: p.phone ?? null, title: null, company: null,
  }));
  for (const e of extracted) {
    const email = e.email?.toLowerCase() ?? null;
    const match = out.find(
      (o) => (email && o.email === email) || (e.phone && o.phone && digits(o.phone) === digits(e.phone)) ||
        (!email && !e.phone && e.name && o.name === e.name),
    );
    if (match) {
      match.name ??= e.name; match.phone ??= e.phone; match.title ??= e.title; match.company ??= e.company;
    } else {
      out.push({ ...e, email });
    }
  }
  return out;
}
const digits = (s: string) => s.replace(/\D/g, "");
function prettyDomain(domain: string) {
  const base = domain.replace(/^(www|mail)\./, "").split(".")[0];
  return base.charAt(0).toUpperCase() + base.slice(1);
}
