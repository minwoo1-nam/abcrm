import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { DEAL_STAGES } from "../ai/extractor.js";
import type { CrmStore } from "../crm/store.js";
import type { IngestPipeline } from "../pipeline/ingest.js";
import type { Transcriber } from "../connectors/recordings.js";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";

export const SERVER_INFO = { name: "abcrm", version: "0.1.0" };

const INSTRUCTIONS = `ABCrm은 이메일·미팅·통화가 자동으로 기록되는 영업 CRM이다.
- 사용자는 CRM에 직접 입력하지 않는다. 고객·딜·할 일 질문에는 먼저 이 서버의 도구로 사실을 조회한 뒤 답한다.
- 사용자가 활동을 말로 전하면("방금 A사와 통화했는데…") log_activity로 남긴다.
- 딜 변경은 update_deal로 하되, AI 제안(pending suggestion)은 사용자가 동의했을 때만 apply한다.
- draft_followup은 초안 재료만 준다. 메일 발송은 사용자가 직접 한다.`;

type Json = object;
const ok = (data: Json) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });
const fail = (message: string) => ({ content: [{ type: "text" as const, text: message }], isError: true });

const READ = { readOnlyHint: true, openWorldHint: false } as const;
const WRITE = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const;

export interface ServerDeps {
  /** 음성 파일 → 텍스트 (STT 설정 시) */
  transcriber?: Transcriber;
  /** 다가오는 외부 미팅 (캘린더 연결 시) */
  upcomingMeetings?: (hours: number) => Promise<{ id: string; title: string | null; start: string | null; attendees: { name?: string; email?: string }[] }[]>;
}

export function buildServer(store: CrmStore, pipeline: IngestPipeline, deps: ServerDeps = {}) {
  const server = new McpServer(SERVER_INFO, { instructions: INSTRUCTIONS });

  async function companyFrom(args: { company_id?: string; company_name?: string }) {
    if (args.company_id) return store.getCompany(args.company_id);
    if (args.company_name) {
      return (await store.findCompanyByName(args.company_name)) ?? (await store.search(args.company_name, 1)).companies[0] ?? null;
    }
    return null;
  }

  // 1. search_crm
  server.registerTool(
    "search_crm",
    {
      title: "CRM 검색",
      description: "회사·고객·딜·활동 기록을 키워드로 한 번에 검색한다. 이름, 이메일, 회사명, 대화 내용 일부로 찾을 수 있다.",
      inputSchema: { query: z.string().min(1), limit: z.number().int().min(1).max(50).optional() },
      annotations: READ,
    },
    async ({ query, limit }) => ok(await store.search(query, limit ?? 10)),
  );

  // 2. get_contact
  server.registerTool(
    "get_contact",
    {
      title: "고객 프로필",
      description: "고객(사람) 한 명의 프로필, 최근 활동, 열린 할 일을 보여준다. contact_id, email, name 중 하나로 찾는다.",
      inputSchema: { contact_id: z.string().optional(), email: z.string().optional(), name: z.string().optional() },
      annotations: READ,
    },
    async ({ contact_id, email, name }) => {
      const contact =
        (contact_id && (await store.getContact(contact_id))) ||
        (email && (await store.findContactByEmail(email))) ||
        (name && ((await store.findContactByName(name)) ?? (await store.search(name, 1)).contacts[0])) ||
        null;
      if (!contact) return fail("해당 고객을 찾지 못했습니다.");
      const [recent_activities, open_tasks] = await Promise.all([
        store.timeline({ contactId: contact.id, limit: 10 }),
        store.listTasks({ companyId: contact.company_id ?? undefined }).then((ts) => ts.filter((t) => t.contact_id === contact.id)),
      ]);
      return ok({ contact, recent_activities, open_tasks });
    },
  );

  // 3. get_company
  server.registerTool(
    "get_company",
    {
      title: "회사 프로필",
      description: "회사(고객사)의 담당자 목록, 진행 중인 딜, 최근 활동, 열린 할 일을 보여준다.",
      inputSchema: { company_id: z.string().optional(), company_name: z.string().optional() },
      annotations: READ,
    },
    async (args) => {
      const company = await companyFrom(args);
      if (!company) return fail("해당 회사를 찾지 못했습니다.");
      const [contacts, deals, recent_activities, open_tasks] = await Promise.all([
        store.contactsOfCompany(company.id),
        store.listDeals({ companyId: company.id, includeClosed: true }),
        store.timeline({ companyId: company.id, limit: 10 }),
        store.listTasks({ companyId: company.id }),
      ]);
      return ok({ company, contacts, deals, recent_activities, open_tasks });
    },
  );

  // 4. get_timeline
  server.registerTool(
    "get_timeline",
    {
      title: "활동 타임라인",
      description: "고객·회사·딜별로 자동 기록된 이메일·미팅·통화·메모를 최신순으로 보여준다.",
      inputSchema: {
        contact_id: z.string().optional(), company_id: z.string().optional(), company_name: z.string().optional(),
        deal_id: z.string().optional(), since: z.string().optional().describe("ISO 날짜 이후만"),
        limit: z.number().int().min(1).max(100).optional(),
      },
      annotations: READ,
    },
    async (args) => {
      let companyId = args.company_id;
      if (!companyId && args.company_name) {
        const co = await companyFrom(args);
        if (!co) return fail("해당 회사를 찾지 못했습니다.");
        companyId = co.id;
      }
      return ok(await store.timeline({ contactId: args.contact_id, companyId, dealId: args.deal_id, since: args.since, limit: args.limit }));
    },
  );

  // 5. list_deals
  server.registerTool(
    "list_deals",
    {
      title: "파이프라인",
      description: "진행 중인 딜 목록과 AI가 제안한 변경(승인 대기)을 보여준다. stale_days로 오래 움직임 없는 딜만 볼 수 있다.",
      inputSchema: {
        stage: z.enum(DEAL_STAGES).optional(), stale_days: z.number().int().min(1).optional(),
        include_closed: z.boolean().optional(), company_name: z.string().optional(),
      },
      annotations: READ,
    },
    async (args) => {
      const co = args.company_name ? await companyFrom(args) : null;
      if (args.company_name && !co) return fail("해당 회사를 찾지 못했습니다.");
      const deals = await store.listDeals({ stage: args.stage, staleDays: args.stale_days, includeClosed: args.include_closed, companyId: co?.id });
      const suggestions = await store.pendingSuggestions();
      return ok(deals.map((d) => ({ ...d, pending_suggestions: suggestions.filter((s) => s.deal_id === d.id) })));
    },
  );

  // 6. update_deal
  server.registerTool(
    "update_deal",
    {
      title: "딜 업데이트",
      description: "딜 단계·금액·마감일을 바꾸거나, AI 제안을 승인(apply_suggestion_id)·기각(dismiss_suggestion_id)한다. 딜이 없으면 company_name과 name으로 새로 만든다.",
      inputSchema: {
        deal_id: z.string().optional(), company_name: z.string().optional(), name: z.string().optional(),
        stage: z.enum(DEAL_STAGES).optional(), amount: z.number().optional(),
        close_date: z.string().optional().describe("YYYY-MM-DD"),
        apply_suggestion_id: z.string().optional(), dismiss_suggestion_id: z.string().optional(),
      },
      annotations: WRITE,
    },
    async (args) => {
      if (args.apply_suggestion_id || args.dismiss_suggestion_id) {
        const id = (args.apply_suggestion_id ?? args.dismiss_suggestion_id)!;
        const s = await store.getSuggestion(id);
        if (!s || s.status !== "pending") return fail("대기 중인 제안을 찾지 못했습니다.");
        if (args.dismiss_suggestion_id) {
          await store.setSuggestionStatus(id, "dismissed");
          return ok({ dismissed: s });
        }
        const patch = s.field === "amount" ? { amount: Number(s.value) } : { [s.field]: s.value };
        const deal = await store.updateDeal(s.deal_id, patch);
        await store.setSuggestionStatus(id, "applied");
        return ok({ applied: s, deal });
      }
      let dealId = args.deal_id;
      if (!dealId) {
        const co = args.company_name ? await companyFrom(args) : null;
        const open = co ? await store.openDealForCompany(co.id) : null;
        if (open) dealId = open.id;
        else {
          if (!args.name && !co) return fail("deal_id 또는 company_name이 필요합니다.");
          const company = co ?? (args.company_name ? await store.createCompany({ name: args.company_name }) : null);
          const deal = await store.createDeal({
            name: args.name ?? `${company?.name} 거래`, company_id: company?.id, stage: args.stage, amount: args.amount, close_date: args.close_date,
          });
          return ok({ created: deal });
        }
      }
      const deal = await store.updateDeal(dealId, { name: args.name, stage: args.stage, amount: args.amount, close_date: args.close_date });
      if (!deal) return fail("해당 딜을 찾지 못했습니다.");
      return ok({ updated: deal });
    },
  );

  // 7. list_tasks
  server.registerTool(
    "list_tasks",
    {
      title: "할 일",
      description: "자동으로 생긴 할 일을 보여준다. kind: promise(대화에서 뽑은 약속), reply(답장 안 한 고객 메일), stale_deal(오래 조용한 딜). reply·stale_deal은 이후 연락이 생기면 자동으로 완료된다.",
      inputSchema: {
        status: z.enum(["open", "done"]).optional(), due_before: z.string().optional().describe("YYYY-MM-DD 이전 마감 (마감 없는 일 포함)"),
        company_name: z.string().optional(),
      },
      annotations: READ,
    },
    async (args) => {
      const co = args.company_name ? await companyFrom(args) : null;
      return ok(await store.listTasks({ status: args.status, dueBefore: args.due_before, companyId: co?.id }));
    },
  );

  // 8. complete_task
  server.registerTool(
    "complete_task",
    { title: "할 일 완료", description: "할 일을 완료 처리한다.", inputSchema: { task_id: z.string() }, annotations: WRITE },
    async ({ task_id }) => ((await store.completeTask(task_id)) ? ok({ completed: task_id }) : fail("해당 할 일을 찾지 못했습니다.")),
  );

  // 9. log_activity
  server.registerTool(
    "log_activity",
    {
      title: "대화로 활동 남기기",
      description: "사용자가 말로 전한 활동(통화, 대면 미팅, 메모)을 기록한다. AI가 고객·회사·딜에 자동 연결하고 후속 조치를 뽑는다.",
      inputSchema: {
        text: z.string().min(1).describe("사용자가 말한 내용 그대로"),
        type: z.enum(["call", "meeting", "note", "email"]).optional(),
        occurred_at: z.string().optional().describe("ISO 시각. 없으면 지금"),
        company_name: z.string().optional(),
        contact_name: z.string().optional(), contact_email: z.string().optional(), contact_phone: z.string().optional(),
      },
      annotations: WRITE,
    },
    async (args) => {
      const participant = args.contact_name || args.contact_email || args.contact_phone
        ? [{ name: args.contact_name, email: args.contact_email, phone: args.contact_phone }] : [];
      const res = await pipeline.ingest({
        source: "mcp", externalId: randomUUID(), type: args.type ?? "note",
        occurredAt: args.occurred_at ?? new Date().toISOString(), text: args.text,
        participants: participant, companyHint: args.company_name,
      });
      return ok(res);
    },
  );

  // 10. ingest_recording
  server.registerTool(
    "ingest_recording",
    {
      title: "통화·미팅 녹취 기록",
      description: "통화나 미팅의 녹취 텍스트(transcript) 또는 이 컴퓨터의 음성 파일 경로(audio_path)를 받아 요약, 다음 액션, 딜 신호와 함께 타임라인에 남긴다. 녹음 폴더(ABCRM_RECORDINGS_DIR)에 넣은 파일은 이 도구 없이도 자동으로 기록된다.",
      inputSchema: {
        transcript: z.string().optional(), audio_path: z.string().optional().describe("음성 파일 절대 경로 (STT 설정 필요)"),
        type: z.enum(["call", "meeting"]),
        title: z.string().optional(), occurred_at: z.string().optional(),
        participants: z.array(z.object({ name: z.string().optional(), email: z.string().optional(), phone: z.string().optional() })).optional(),
        company_name: z.string().optional(),
        external_id: z.string().optional().describe("같은 녹취를 두 번 넣지 않도록 하는 ID (파일명 등)"),
      },
      annotations: WRITE,
    },
    async (args) => {
      let text = args.transcript;
      if (!text && args.audio_path) {
        if (!deps.transcriber) return fail("음성 변환(STT)이 설정되지 않았습니다. ABCRM_STT_BASE_URL 또는 OPENAI_API_KEY를 설정해 주세요.");
        const data = await readFile(args.audio_path);
        text = await deps.transcriber.transcribe({ path: args.audio_path, data, filename: basename(args.audio_path) });
      }
      if (!text?.trim()) return fail("transcript 또는 audio_path가 필요합니다.");
      return ok(await pipeline.ingest({
        source: "recording", externalId: args.external_id ?? args.audio_path ?? randomUUID(), type: args.type,
        occurredAt: args.occurred_at ?? new Date().toISOString(), subject: args.title, text,
        participants: args.participants ?? [], companyHint: args.company_name,
      }));
    },
  );

  // 11. meeting_brief
  async function briefFor(co: { id: string } | null, contact: { id: string; company_id: string | null } | null) {
    const timeline = await store.timeline({ companyId: co?.id, contactId: co ? undefined : contact?.id, limit: 15 });
    const deals = co ? await store.listDeals({ companyId: co.id, includeClosed: true }) : [];
    const open_tasks = co ? await store.listTasks({ companyId: co.id }) : [];
    const people = co ? await store.contactsOfCompany(co.id) : contact ? [contact] : [];
    return {
      company: co, people, deals, open_promises: open_tasks,
      relationship: {
        first_contact_at: timeline.at(-1)?.occurred_at ?? null,
        last_contact_at: timeline[0]?.occurred_at ?? null,
        activity_count: timeline.length,
        recent_sentiment: timeline.slice(0, 5).map((a) => a.sentiment),
      },
      recent_activities: timeline,
    };
  }
  const BRIEF_GUIDE = "1) 관계 요약 2) 딜 상태와 걸림돌 3) 우리가 지키지 않은 약속 4) 이번 미팅에서 확인할 질문 3개";
  server.registerTool(
    "meeting_brief",
    {
      title: "미팅 브리핑",
      description: "미팅 상대 회사(또는 사람)에 대해 지금까지의 관계, 진행 중인 딜, 미해결 약속, 최근 분위기를 모아 준다. 대상을 주지 않으면 캘린더의 다가오는 외부 미팅 전부를 브리핑한다. 이 재료로 브리핑을 작성해 사용자에게 보여준다.",
      inputSchema: {
        company_name: z.string().optional(), contact_email: z.string().optional(),
        hours_ahead: z.number().int().min(1).max(336).optional().describe("대상 없이 부를 때 볼 기간 (기본 48시간)"),
      },
      annotations: READ,
    },
    async (args) => {
      if (!args.company_name && !args.contact_email) {
        if (!deps.upcomingMeetings) return fail("캘린더가 연결되어 있지 않습니다. company_name이나 contact_email을 지정해 주세요.");
        const meetings = await deps.upcomingMeetings(args.hours_ahead ?? 48);
        const out = [];
        for (const m of meetings) {
          let contact = null;
          for (const a of m.attendees) {
            if (a.email && (contact = await store.findContactByEmail(a.email))) break;
          }
          const co = contact?.company_id ? await store.getCompany(contact.company_id) : null;
          out.push({ meeting: m, known: Boolean(contact), ...(contact ? await briefFor(co, contact) : {}) });
        }
        return ok({ upcoming: out, brief_guide: BRIEF_GUIDE });
      }
      let co = args.company_name ? await companyFrom(args) : null;
      const contact = args.contact_email ? await store.findContactByEmail(args.contact_email) : null;
      if (!co && contact?.company_id) co = await store.getCompany(contact.company_id);
      if (!co && !contact) return fail("브리핑할 회사나 고객을 찾지 못했습니다.");
      return ok({ ...(await briefFor(co, contact)), brief_guide: BRIEF_GUIDE });
    },
  );

  // 12. draft_followup
  server.registerTool(
    "draft_followup",
    {
      title: "후속 메일 초안 재료",
      description: "최근 대화 맥락, 약속한 일, 딜 상태를 모아 후속 메일 초안을 쓸 재료를 준다. 발송은 하지 않는다. 초안은 사용자 확인 후 사용자가 보낸다.",
      inputSchema: {
        company_name: z.string().optional(), deal_id: z.string().optional(), contact_email: z.string().optional(),
        purpose: z.string().optional().describe("예: 견적 후속, 미팅 감사, 계약 일정 확인"),
      },
      annotations: READ,
    },
    async (args) => {
      const deal = args.deal_id ? await store.getDeal(args.deal_id) : null;
      const contact = args.contact_email ? await store.findContactByEmail(args.contact_email) : null;
      const co = (args.company_name && (await companyFrom(args))) ||
        (deal?.company_id && (await store.getCompany(deal.company_id))) ||
        (contact?.company_id && (await store.getCompany(contact.company_id))) || null;
      if (!co && !contact) return fail("대상 회사나 고객을 찾지 못했습니다.");
      const people = co ? await store.contactsOfCompany(co.id) : [contact!];
      const recipient = contact ?? people.find((p) => p.email) ?? null;
      return ok({
        recipient, company: co,
        deal: deal ?? (co ? await store.openDealForCompany(co.id) : null),
        last_activities: await store.timeline({ companyId: co?.id, contactId: co ? undefined : contact?.id, limit: 5 }),
        our_open_promises: co ? await store.listTasks({ companyId: co.id }) : [],
        purpose: args.purpose ?? "최근 대화에 이어지는 후속 연락",
        draft_guide: "한국어 비즈니스 메일. 지난 대화의 구체적 내용 1개 언급, 약속한 것의 진행 상황, 다음 단계 제안 1개, 5문장 이내.",
      });
    },
  );

  // 13. sync_status
  server.registerTool(
    "sync_status",
    {
      title: "수집 상태",
      description: "연결된 채널(Gmail, Calendar, 녹취)과 채널별로 자동 수집된 활동 수, 마지막 수집 시각을 보여준다.",
      inputSchema: {},
      annotations: READ,
    },
    async () => ok({ extractor: pipeline.extractor.name, connections: await store.connections(), activities_by_source: await store.activityCounts() }),
  );

  // ---------- prompts ----------
  server.registerPrompt(
    "daily_briefing",
    { title: "오늘의 영업 브리핑", description: "오늘 할 후속 연락, 움직임 없는 딜, 승인 대기 중인 AI 제안을 정리한다." },
    () => ({
      messages: [{
        role: "user",
        content: {
          type: "text",
          text: `ABCrm 도구로 오늘의 영업 브리핑을 만들어줘.
1. list_tasks(due_before=오늘)로 오늘까지 해야 할 일. kind별로 나눠서: reply(답장 안 한 고객 메일), stale_deal(오래 조용한 딜), promise(내가 약속한 일)
2. meeting_brief()로 오늘·내일 외부 미팅 브리핑 (캘린더 미연결이면 건너뜀)
3. list_deals의 pending_suggestions로 승인 대기 중인 AI 제안 (승인할지 나에게 물어봐)
우선순위 순으로 짧게 정리하고, 각 항목에 바로 할 수 있는 다음 행동을 붙여줘.`,
        },
      }],
    }),
  );
  server.registerPrompt(
    "weekly_pipeline_review",
    { title: "주간 파이프라인 리뷰", description: "단계별 딜 현황과 이번 주 변화, 위험 딜을 리뷰한다." },
    () => ({
      messages: [{
        role: "user",
        content: {
          type: "text",
          text: `ABCrm 도구로 주간 파이프라인 리뷰를 해줘.
- list_deals로 단계별 딜 수와 금액 합계
- 각 딜의 get_timeline(since=7일 전)로 이번 주 진전
- 분위기가 나빠졌거나 2주 이상 조용한 딜을 위험 딜로 표시하고 대응을 제안`,
        },
      }],
    }),
  );

  return server;
}
