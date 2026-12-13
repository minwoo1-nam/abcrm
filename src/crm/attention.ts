import type { CrmStore } from "./store.js";

export interface AttentionOptions {
  /** 고객 메일에 이 시간 넘게 답이 없으면 할 일을 만든다 */
  replyHours?: number;
  /** 진행 중인 딜에 이 일수 넘게 활동이 없으면 할 일을 만든다 */
  staleDays?: number;
  now?: Date;
}

export interface AttentionReport {
  reply_tasks_created: number;
  reply_tasks_closed: number;
  stale_deal_tasks_created: number;
  stale_deal_tasks_closed: number;
}

/**
 * 사람이 챙기지 않아도 놓치지 않게: 수집이 끝날 때마다 돌려서
 * - 답장 안 한 고객 메일 → '답장 필요' 할 일 (이후 우리 쪽 연락이 생기면 자동 완료)
 * - 오래 조용한 딜 → '후속 연락' 할 일 (이후 활동이 생기면 자동 완료)
 */
export async function runAttentionRules(store: CrmStore, opts: AttentionOptions = {}): Promise<AttentionReport> {
  const db = store.db;
  const ws = store.workspaceId;
  const now = (opts.now ?? new Date()).toISOString();
  const replyHours = opts.replyHours ?? Number(process.env.ABCRM_REPLY_HOURS ?? 24);
  const staleDays = opts.staleDays ?? Number(process.env.ABCRM_STALE_DAYS ?? 14);
  const today = now.slice(0, 10);

  // 1-a. 답장 대기: 회사별 마지막 메일이 고객이 보낸 것이고, 그 뒤로 우리 쪽 연락(보낸 메일·통화·미팅)이 없음
  const waiting = await db.query<{ id: string; subject: string | null; company_id: string; deal_id: string | null; company_name: string; contact_id: string | null }>(
    `SELECT a.id, a.subject, a.company_id, a.deal_id, co.name AS company_name,
            (SELECT p.contact_id FROM activity_participants p WHERE p.activity_id=a.id LIMIT 1) AS contact_id
     FROM activities a JOIN companies co ON co.id=a.company_id
     WHERE a.workspace_id=$1 AND a.type='email' AND a.direction='inbound'
       AND a.occurred_at < $2::timestamptz - ($3::int * interval '1 hour')
       AND a.occurred_at > $2::timestamptz - interval '30 days'
       AND NOT EXISTS (
         SELECT 1 FROM activities b WHERE b.workspace_id=a.workspace_id AND b.company_id=a.company_id
           AND b.occurred_at > a.occurred_at AND (b.direction='outbound' OR b.type IN ('call','meeting','note')))
       AND NOT EXISTS (
         SELECT 1 FROM activities c WHERE c.workspace_id=a.workspace_id AND c.company_id=a.company_id
           AND c.type='email' AND c.direction='inbound' AND c.occurred_at > a.occurred_at)
       AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.workspace_id=a.workspace_id AND t.kind='reply' AND t.source_activity_id=a.id)`,
    [ws, now, replyHours],
  );
  for (const w of waiting) {
    await store.createTask({
      kind: "reply", title: `${w.company_name} 메일에 답장 필요${w.subject ? `: ${w.subject}` : ""}`, due_date: today,
      company_id: w.company_id, deal_id: w.deal_id, contact_id: w.contact_id, source_activity_id: w.id,
    });
  }

  // 1-b. 답장했으면(또는 통화·미팅을 했으면) 답장 대기 할 일을 자동으로 닫는다
  const closedReply = await db.query(
    `UPDATE tasks t SET status='done', completed_at=now()
     FROM activities a
     WHERE t.workspace_id=$1 AND t.kind='reply' AND t.status='open' AND a.id=t.source_activity_id
       AND EXISTS (SELECT 1 FROM activities b WHERE b.workspace_id=t.workspace_id AND b.company_id=a.company_id
         AND b.occurred_at > a.occurred_at AND (b.direction='outbound' OR b.type IN ('call','meeting','note')))
     RETURNING t.id`,
    [ws],
  );

  // 2-a. 정체 딜
  const stale = await db.query<{ id: string; name: string; company_id: string | null; last: string }>(
    `SELECT d.id, d.name, d.company_id, coalesce(d.last_activity_at, d.created_at) AS last
     FROM deals d
     WHERE d.workspace_id=$1 AND d.stage NOT IN ('won','lost')
       AND coalesce(d.last_activity_at, d.created_at) < $2::timestamptz - ($3::int * interval '1 day')
       AND NOT EXISTS (SELECT 1 FROM tasks t WHERE t.workspace_id=d.workspace_id AND t.kind='stale_deal' AND t.deal_id=d.id AND t.status='open')`,
    [ws, now, staleDays],
  );
  for (const d of stale) {
    const days = Math.floor((Date.parse(now) - new Date(d.last).getTime()) / 864e5);
    await store.createTask({ kind: "stale_deal", title: `${d.name}: ${days}일째 연락 없음, 후속 연락 필요`, due_date: today, deal_id: d.id, company_id: d.company_id });
  }

  // 2-b. 다시 활동이 생긴 딜의 정체 알림은 닫는다
  const closedStale = await db.query(
    `UPDATE tasks t SET status='done', completed_at=now()
     FROM deals d
     WHERE t.workspace_id=$1 AND t.kind='stale_deal' AND t.status='open' AND d.id=t.deal_id
       AND (d.stage IN ('won','lost') OR d.last_activity_at > t.created_at)
     RETURNING t.id`,
    [ws],
  );

  return {
    reply_tasks_created: waiting.length,
    reply_tasks_closed: closedReply.length,
    stale_deal_tasks_created: stale.length,
    stale_deal_tasks_closed: closedStale.length,
  };
}
