import type { Db } from "../db/client.js";

export interface Company { id: string; name: string; domain: string | null; industry: string | null }
export interface Contact {
  id: string; name: string | null; email: string | null; phone: string | null; title: string | null;
  company_id: string | null; company_name?: string | null;
}
export interface Deal {
  id: string; name: string; stage: string; amount: string | null; currency: string | null;
  close_date: string | null; confidence: number | null; company_id: string | null; company_name?: string | null;
  last_activity_at: string | null; updated_at: string;
}
export interface Activity {
  id: string; type: string; source: string; occurred_at: string; subject: string | null; summary: string;
  sentiment: string | null; company_id: string | null; deal_id: string | null; company_name?: string | null;
  participants?: string[];
}
export interface Task {
  id: string; title: string; kind?: string; due_date: string | null; status: string; contact_id: string | null;
  company_id: string | null; deal_id: string | null; company_name?: string | null; source_activity_id: string | null;
}
export interface DealSuggestion {
  id: string; deal_id: string; field: string; value: string; reason: string | null;
  source_activity_id: string | null; status: string; created_at: string;
}

export const FREE_EMAIL_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "naver.com", "daum.net", "hanmail.net", "kakao.com", "nate.com",
  "hotmail.com", "outlook.com", "live.com", "yahoo.com", "icloud.com", "me.com", "proton.me",
]);

export function emailDomain(email: string | null | undefined): string | null {
  if (!email) return null;
  const at = email.lastIndexOf("@");
  return at < 0 ? null : email.slice(at + 1).toLowerCase();
}

/** 날짜·숫자를 JSON 친화적인 문자열로 */
function norm<T>(row: T): T {
  const out: Record<string, unknown> = { ...(row as Record<string, unknown>) };
  for (const [k, v] of Object.entries(out)) {
    if (v instanceof Date) out[k] = k.endsWith("_date") ? v.toISOString().slice(0, 10) : v.toISOString();
  }
  return out as T;
}

/** CRM 저장소: 모든 쿼리는 하나의 워크스페이스 범위 안에서만 동작한다. */
export class CrmStore {
  constructor(readonly db: Db, readonly workspaceId = "default") {}

  async init(name = "My Workspace") {
    await this.db.query(
      `INSERT INTO workspaces (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`,
      [this.workspaceId, name],
    );
  }

  private async rows<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    return (await this.db.query<T>(sql, params)).map(norm);
  }
  private async one<T>(sql: string, params: unknown[] = []): Promise<T | null> {
    return (await this.rows<T>(sql, params))[0] ?? null;
  }

  // ---------- companies ----------
  async findCompanyByDomain(domain: string) {
    return this.one<Company>(`SELECT id, name, domain, industry FROM companies WHERE workspace_id=$1 AND domain=$2`, [this.workspaceId, domain]);
  }
  async findCompanyByName(name: string) {
    return this.one<Company>(
      `SELECT id, name, domain, industry FROM companies WHERE workspace_id=$1 AND lower(name)=lower($2)`,
      [this.workspaceId, name],
    );
  }
  async createCompany(c: { name: string; domain?: string | null; industry?: string | null }) {
    return (await this.one<Company>(
      `INSERT INTO companies (workspace_id, name, domain, industry) VALUES ($1,$2,$3,$4)
       RETURNING id, name, domain, industry`,
      [this.workspaceId, c.name, c.domain ?? null, c.industry ?? null],
    ))!;
  }
  async getCompany(id: string) {
    return this.one<Company>(`SELECT id, name, domain, industry FROM companies WHERE workspace_id=$1 AND id=$2`, [this.workspaceId, id]);
  }

  // ---------- contacts ----------
  private contactSelect = `SELECT ct.id, ct.name, ct.email, ct.phone, ct.title, ct.company_id, co.name AS company_name
    FROM contacts ct LEFT JOIN companies co ON co.id = ct.company_id`;
  async findContactByEmail(email: string) {
    return this.one<Contact>(`${this.contactSelect} WHERE ct.workspace_id=$1 AND ct.email=$2`, [this.workspaceId, email.toLowerCase()]);
  }
  async findContactByPhone(phone: string) {
    const digits = phone.replace(/\D/g, "");
    return this.one<Contact>(
      `${this.contactSelect} WHERE ct.workspace_id=$1 AND regexp_replace(coalesce(ct.phone,''), '\\D', '', 'g') = $2`,
      [this.workspaceId, digits],
    );
  }
  async findContactByName(name: string) {
    return this.one<Contact>(`${this.contactSelect} WHERE ct.workspace_id=$1 AND ct.name=$2`, [this.workspaceId, name]);
  }
  async createContact(c: { name?: string | null; email?: string | null; phone?: string | null; title?: string | null; company_id?: string | null }) {
    const row = await this.one<{ id: string }>(
      `INSERT INTO contacts (workspace_id, name, email, phone, title, company_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [this.workspaceId, c.name ?? null, c.email?.toLowerCase() ?? null, c.phone ?? null, c.title ?? null, c.company_id ?? null],
    );
    return (await this.getContact(row!.id))!;
  }
  /** 비어 있는 필드만 채운다 (사람이 고친 값이나 기존 값을 덮어쓰지 않음) */
  async enrichContact(id: string, c: { name?: string | null; phone?: string | null; title?: string | null; company_id?: string | null }) {
    await this.db.query(
      `UPDATE contacts SET name=coalesce(name,$3), phone=coalesce(phone,$4), title=coalesce(title,$5), company_id=coalesce(company_id,$6)
       WHERE workspace_id=$1 AND id=$2`,
      [this.workspaceId, id, c.name ?? null, c.phone ?? null, c.title ?? null, c.company_id ?? null],
    );
  }
  async getContact(id: string) {
    return this.one<Contact>(`${this.contactSelect} WHERE ct.workspace_id=$1 AND ct.id=$2`, [this.workspaceId, id]);
  }
  async contactsOfCompany(companyId: string) {
    return this.rows<Contact>(`${this.contactSelect} WHERE ct.workspace_id=$1 AND ct.company_id=$2 ORDER BY ct.name`, [this.workspaceId, companyId]);
  }

  // ---------- deals ----------
  private dealSelect = `SELECT d.id, d.name, d.stage, d.amount::text AS amount, d.currency, d.close_date, d.confidence,
      d.company_id, co.name AS company_name, d.last_activity_at, d.updated_at
    FROM deals d LEFT JOIN companies co ON co.id = d.company_id`;
  async getDeal(id: string) {
    return this.one<Deal>(`${this.dealSelect} WHERE d.workspace_id=$1 AND d.id=$2`, [this.workspaceId, id]);
  }
  async openDealForCompany(companyId: string) {
    return this.one<Deal>(
      `${this.dealSelect} WHERE d.workspace_id=$1 AND d.company_id=$2 AND d.stage NOT IN ('won','lost')
       ORDER BY d.updated_at DESC LIMIT 1`,
      [this.workspaceId, companyId],
    );
  }
  async createDeal(d: { name: string; company_id?: string | null; stage?: string; amount?: number | null; close_date?: string | null }) {
    const row = await this.one<{ id: string }>(
      `INSERT INTO deals (workspace_id, name, company_id, stage, amount, close_date) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [this.workspaceId, d.name, d.company_id ?? null, d.stage ?? "lead", d.amount ?? null, d.close_date ?? null],
    );
    return (await this.getDeal(row!.id))!;
  }
  async updateDeal(id: string, patch: { name?: string; stage?: string; amount?: number | null; close_date?: string | null; confidence?: number | null }) {
    const sets: string[] = [];
    const params: unknown[] = [this.workspaceId, id];
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined) continue;
      params.push(v);
      sets.push(`${k}=$${params.length}`);
    }
    if (sets.length) {
      await this.db.query(`UPDATE deals SET ${sets.join(", ")}, updated_at=now() WHERE workspace_id=$1 AND id=$2`, params);
    }
    return this.getDeal(id);
  }
  async touchDeal(id: string, at: string) {
    await this.db.query(
      `UPDATE deals SET last_activity_at = greatest(coalesce(last_activity_at, $3::timestamptz), $3::timestamptz) WHERE workspace_id=$1 AND id=$2`,
      [this.workspaceId, id, at],
    );
  }
  async listDeals(f: { stage?: string; companyId?: string; staleDays?: number; includeClosed?: boolean; limit?: number } = {}) {
    const where = ["d.workspace_id=$1"];
    const params: unknown[] = [this.workspaceId];
    if (f.stage) { params.push(f.stage); where.push(`d.stage=$${params.length}`); }
    else if (!f.includeClosed) where.push(`d.stage NOT IN ('won','lost')`);
    if (f.companyId) { params.push(f.companyId); where.push(`d.company_id=$${params.length}`); }
    if (f.staleDays !== undefined) {
      params.push(f.staleDays);
      where.push(`coalesce(d.last_activity_at, d.created_at) < now() - ($${params.length}::int * interval '1 day')`);
    }
    params.push(f.limit ?? 50);
    return this.rows<Deal>(
      `${this.dealSelect} WHERE ${where.join(" AND ")} ORDER BY d.last_activity_at DESC NULLS LAST LIMIT $${params.length}`,
      params,
    );
  }

  // ---------- suggestions ----------
  async addSuggestion(s: { deal_id: string; field: string; value: string; reason?: string | null; source_activity_id?: string | null }) {
    // 같은 내용의 대기 중 제안이 있으면 중복으로 만들지 않는다
    const dup = await this.one<DealSuggestion>(
      `SELECT * FROM deal_suggestions WHERE workspace_id=$1 AND deal_id=$2 AND field=$3 AND value=$4 AND status='pending'`,
      [this.workspaceId, s.deal_id, s.field, s.value],
    );
    if (dup) return dup;
    return (await this.one<DealSuggestion>(
      `INSERT INTO deal_suggestions (workspace_id, deal_id, field, value, reason, source_activity_id)
       VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [this.workspaceId, s.deal_id, s.field, s.value, s.reason ?? null, s.source_activity_id ?? null],
    ))!;
  }
  async pendingSuggestions(dealId?: string) {
    return this.rows<DealSuggestion>(
      `SELECT * FROM deal_suggestions WHERE workspace_id=$1 AND status='pending' ${dealId ? "AND deal_id=$2" : ""} ORDER BY created_at`,
      dealId ? [this.workspaceId, dealId] : [this.workspaceId],
    );
  }
  async getSuggestion(id: string) {
    return this.one<DealSuggestion>(`SELECT * FROM deal_suggestions WHERE workspace_id=$1 AND id=$2`, [this.workspaceId, id]);
  }
  async setSuggestionStatus(id: string, status: "applied" | "dismissed") {
    await this.db.query(`UPDATE deal_suggestions SET status=$3 WHERE workspace_id=$1 AND id=$2`, [this.workspaceId, id, status]);
  }

  // ---------- activities ----------
  async findActivity(source: string, externalId: string) {
    return this.one<Activity>(
      `SELECT id, type, source, occurred_at, subject, summary, sentiment, company_id, deal_id FROM activities
       WHERE workspace_id=$1 AND source=$2 AND external_id=$3`,
      [this.workspaceId, source, externalId],
    );
  }
  async createActivity(a: {
    type: string; source: string; external_id: string; occurred_at: string; subject?: string | null; summary: string;
    sentiment?: string | null; raw_text?: string | null; company_id?: string | null; deal_id?: string | null; contact_ids: string[];
    direction?: "inbound" | "outbound" | null;
  }) {
    const row = await this.one<{ id: string }>(
      `INSERT INTO activities (workspace_id, type, source, external_id, occurred_at, subject, summary, sentiment, raw_text, company_id, deal_id, direction)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id`,
      [this.workspaceId, a.type, a.source, a.external_id, a.occurred_at, a.subject ?? null, a.summary, a.sentiment ?? null,
        a.raw_text ?? null, a.company_id ?? null, a.deal_id ?? null, a.direction ?? null],
    );
    for (const cid of new Set(a.contact_ids)) {
      await this.db.query(`INSERT INTO activity_participants (activity_id, contact_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [row!.id, cid]);
    }
    return row!.id;
  }
  async timeline(f: { contactId?: string; companyId?: string; dealId?: string; limit?: number; since?: string }) {
    const where = ["a.workspace_id=$1"];
    const params: unknown[] = [this.workspaceId];
    if (f.contactId) { params.push(f.contactId); where.push(`EXISTS (SELECT 1 FROM activity_participants p WHERE p.activity_id=a.id AND p.contact_id=$${params.length})`); }
    if (f.companyId) { params.push(f.companyId); where.push(`a.company_id=$${params.length}`); }
    if (f.dealId) { params.push(f.dealId); where.push(`a.deal_id=$${params.length}`); }
    if (f.since) { params.push(f.since); where.push(`a.occurred_at >= $${params.length}`); }
    params.push(f.limit ?? 20);
    return this.rows<Activity>(
      `SELECT a.id, a.type, a.source, a.occurred_at, a.subject, a.summary, a.sentiment, a.company_id, a.deal_id,
         co.name AS company_name,
         coalesce((SELECT array_agg(coalesce(ct.name, ct.email) ORDER BY ct.name) FROM activity_participants p JOIN contacts ct ON ct.id=p.contact_id WHERE p.activity_id=a.id), '{}') AS participants
       FROM activities a LEFT JOIN companies co ON co.id=a.company_id
       WHERE ${where.join(" AND ")} ORDER BY a.occurred_at DESC LIMIT $${params.length}`,
      params,
    );
  }

  // ---------- tasks ----------
  async createTask(t: { title: string; kind?: string; due_date?: string | null; contact_id?: string | null; company_id?: string | null; deal_id?: string | null; source_activity_id?: string | null }) {
    return (await this.one<Task>(
      `INSERT INTO tasks (workspace_id, title, kind, due_date, contact_id, company_id, deal_id, source_activity_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id, title, kind, due_date, status, contact_id, company_id, deal_id, source_activity_id`,
      [this.workspaceId, t.title, t.kind ?? "promise", t.due_date ?? null, t.contact_id ?? null, t.company_id ?? null, t.deal_id ?? null, t.source_activity_id ?? null],
    ))!;
  }
  async listTasks(f: { status?: "open" | "done"; dueBefore?: string; companyId?: string; dealId?: string; limit?: number } = {}) {
    const where = ["t.workspace_id=$1"];
    const params: unknown[] = [this.workspaceId];
    params.push(f.status ?? "open"); where.push(`t.status=$${params.length}`);
    if (f.dueBefore) { params.push(f.dueBefore); where.push(`(t.due_date IS NULL OR t.due_date <= $${params.length})`); }
    if (f.companyId) { params.push(f.companyId); where.push(`t.company_id=$${params.length}`); }
    if (f.dealId) { params.push(f.dealId); where.push(`t.deal_id=$${params.length}`); }
    params.push(f.limit ?? 50);
    return this.rows<Task>(
      `SELECT t.id, t.title, t.kind, t.due_date, t.status, t.contact_id, t.company_id, t.deal_id, t.source_activity_id, co.name AS company_name
       FROM tasks t LEFT JOIN companies co ON co.id=t.company_id
       WHERE ${where.join(" AND ")} ORDER BY t.due_date NULLS LAST, t.created_at LIMIT $${params.length}`,
      params,
    );
  }
  async completeTask(id: string) {
    const rows = await this.rows<{ id: string }>(
      `UPDATE tasks SET status='done', completed_at=now() WHERE workspace_id=$1 AND id=$2 RETURNING id`,
      [this.workspaceId, id],
    );
    return rows.length > 0;
  }

  // ---------- search ----------
  async search(q: string, limit = 10) {
    const like = `%${q}%`;
    const p = [this.workspaceId, like, limit];
    const [companies, contacts, deals, activities] = await Promise.all([
      this.rows<Company>(`SELECT id, name, domain, industry FROM companies WHERE workspace_id=$1 AND (name ILIKE $2 OR domain ILIKE $2) LIMIT $3`, p),
      this.rows<Contact>(`${this.contactSelect} WHERE ct.workspace_id=$1 AND (ct.name ILIKE $2 OR ct.email ILIKE $2 OR ct.title ILIKE $2 OR ct.phone ILIKE $2) LIMIT $3`, p),
      this.rows<Deal>(`${this.dealSelect} WHERE d.workspace_id=$1 AND (d.name ILIKE $2 OR co.name ILIKE $2) LIMIT $3`, p),
      this.rows<Activity>(
        `SELECT a.id, a.type, a.source, a.occurred_at, a.subject, a.summary, a.sentiment, a.company_id, a.deal_id, co.name AS company_name
         FROM activities a LEFT JOIN companies co ON co.id=a.company_id
         WHERE a.workspace_id=$1 AND (a.summary ILIKE $2 OR a.subject ILIKE $2 OR a.raw_text ILIKE $2)
         ORDER BY a.occurred_at DESC LIMIT $3`, p),
    ]);
    return { companies, contacts, deals, activities };
  }

  // ---------- connections ----------
  async connections() {
    return this.rows<{ channel: string; account: string | null; status: string; last_synced_at: string | null; last_error: string | null }>(
      `SELECT channel, account, status, last_synced_at, last_error FROM connections WHERE workspace_id=$1 ORDER BY channel`,
      [this.workspaceId],
    );
  }
  async upsertConnection(c: { channel: string; account: string; secret?: string | null }) {
    await this.db.query(
      `INSERT INTO connections (workspace_id, channel, account, secret, status) VALUES ($1,$2,$3,$4,'active')
       ON CONFLICT (workspace_id, channel, account) DO UPDATE SET secret=coalesce(EXCLUDED.secret, connections.secret), status='active', last_error=NULL`,
      [this.workspaceId, c.channel, c.account, c.secret ?? null],
    );
  }
  async activeConnections(channel?: string) {
    return this.rows<{ id: string; channel: string; account: string; secret: string | null; sync_cursor: string | null; last_synced_at: string | null }>(
      `SELECT id, channel, account, secret, sync_cursor, last_synced_at FROM connections
       WHERE workspace_id=$1 AND status='active' ${channel ? "AND channel=$2" : ""} ORDER BY channel, account`,
      channel ? [this.workspaceId, channel] : [this.workspaceId],
    );
  }
  async markSynced(id: string, cursor: string | null) {
    await this.db.query(
      `UPDATE connections SET sync_cursor=$3, last_synced_at=now(), last_error=NULL WHERE workspace_id=$1 AND id=$2`,
      [this.workspaceId, id, cursor],
    );
  }
  async markSyncError(id: string, error: string, fatal = false) {
    await this.db.query(
      `UPDATE connections SET last_error=$3, status=CASE WHEN $4 THEN 'error' ELSE status END WHERE workspace_id=$1 AND id=$2`,
      [this.workspaceId, id, error.slice(0, 500), fatal],
    );
  }

  async activityCounts() {
    return this.rows<{ source: string; count: number; last_at: string | null }>(
      `SELECT source, count(*)::int AS count, max(occurred_at) AS last_at FROM activities WHERE workspace_id=$1 GROUP BY source ORDER BY source`,
      [this.workspaceId],
    );
  }
}
