import { afterEach, describe, expect, it } from "vitest";
import { runAttentionRules } from "../src/crm/attention.js";
import { gmailToActivity } from "../src/connectors/google/gmail.js";
import { memoryApp } from "./helpers.js";

let close: (() => Promise<void>) | undefined;
afterEach(async () => { await close?.(); close = undefined; });

const NOW = new Date("2026-12-13T09:00:00Z");
const h = (hours: number) => new Date(NOW.getTime() - hours * 3600e3).toISOString();
const mail = (id: string, at: string, direction: "inbound" | "outbound", subject = "견적 문의") => ({
  source: "gmail", externalId: id, type: "email" as const, occurredAt: at, subject, direction, text: "본문",
  participants: direction === "inbound"
    ? [{ name: "김하늘", email: "haneul@acme-corp.example" }, { email: "me@mysales.example" }]
    : [{ email: "me@mysales.example" }, { name: "김하늘", email: "haneul@acme-corp.example" }],
});

describe("답장 대기 알림", () => {
  it("24시간 넘게 답 안 한 고객 메일에 할 일을 한 번만 만들고, 답장하면 자동으로 닫는다", async () => {
    const app = await memoryApp(undefined, { ABCRM_INTERNAL_DOMAINS: "mysales.example" }); close = app.close;
    await app.pipeline.ingest(mail("m1", h(30), "inbound"));
    await app.pipeline.ingest(mail("m2", h(2), "inbound", "추가 질문")); // 아직 24시간 안 됨

    let r = await runAttentionRules(app.store, { now: NOW });
    expect(r.reply_tasks_created).toBe(0); // 더 최근 고객 메일(m2)이 있으니 m1 단독 알림은 만들지 않음

    r = await runAttentionRules(app.store, { now: new Date(NOW.getTime() + 23 * 3600e3) });
    expect(r.reply_tasks_created).toBe(1);
    const [task] = await app.store.listTasks();
    expect(task).toMatchObject({ kind: "reply", title: "Acme-corp 메일에 답장 필요: 추가 질문" });

    r = await runAttentionRules(app.store, { now: new Date(NOW.getTime() + 30 * 3600e3) });
    expect(r.reply_tasks_created).toBe(0); // 중복 없음

    await app.pipeline.ingest(mail("m3", new Date(NOW.getTime() + 31 * 3600e3).toISOString(), "outbound", "Re: 추가 질문"));
    r = await runAttentionRules(app.store, { now: new Date(NOW.getTime() + 32 * 3600e3) });
    expect(r.reply_tasks_closed).toBe(1);
    expect(await app.store.listTasks()).toEqual([]);
  });

  it("방향 설정이 없으면 보낸 사람이 우리 쪽인지로 판단한다", async () => {
    const app = await memoryApp(undefined, { ABCRM_INTERNAL_DOMAINS: "mysales.example" }); close = app.close;
    const { direction, ...noDir } = mail("m1", h(30), "outbound");
    void direction;
    await app.pipeline.ingest(noDir);
    expect((await runAttentionRules(app.store, { now: NOW })).reply_tasks_created).toBe(0);
  });

  it("Gmail의 SENT 라벨로 보낸 메일을 구분한다", () => {
    const base = { id: "x", threadId: "x", payload: { mimeType: "text/plain", body: { data: Buffer.from("hi").toString("base64url") },
      headers: [{ name: "From", value: "me@a.example" }, { name: "To", value: "b@c.example" }, { name: "Subject", value: "s" }] } };
    expect(gmailToActivity({ ...base, labelIds: ["SENT"] })!.direction).toBe("outbound");
    expect(gmailToActivity({ ...base, labelIds: ["INBOX"] })!.direction).toBe("inbound");
  });
});

describe("정체 딜 알림", () => {
  it("14일 넘게 조용한 딜에 할 일을 만들고, 다시 연락하면 닫는다", async () => {
    const app = await memoryApp(); close = app.close;
    const co = await app.store.createCompany({ name: "블루피크", domain: "bluepeak.example" });
    const deal = await app.store.createDeal({ name: "블루피크 정식 계약", company_id: co.id, stage: "qualified" });
    await app.store.touchDeal(deal.id, h(20 * 24));
    const won = await app.store.createDeal({ name: "끝난 딜", company_id: co.id, stage: "won" });
    await app.store.touchDeal(won.id, h(40 * 24));

    let r = await runAttentionRules(app.store, { now: NOW });
    expect(r.stale_deal_tasks_created).toBe(1);
    const [task] = await app.store.listTasks();
    expect(task).toMatchObject({ kind: "stale_deal", title: "블루피크 정식 계약: 20일째 연락 없음, 후속 연락 필요", deal_id: deal.id });
    expect((await runAttentionRules(app.store, { now: NOW })).stale_deal_tasks_created).toBe(0);

    await app.pipeline.ingest({ source: "mcp", externalId: "n1", type: "call", occurredAt: new Date(Date.now() + 1000).toISOString(),
      text: "블루피크 이서준님과 통화", participants: [{ email: "seojun@bluepeak.example" }] });
    r = await runAttentionRules(app.store, { now: NOW });
    expect(r.stale_deal_tasks_closed).toBe(1);
  });
});
