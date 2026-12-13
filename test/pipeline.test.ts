import { afterEach, describe, expect, it } from "vitest";
import { memoryApp, ScriptedExtractor } from "./helpers.js";

let close: (() => Promise<void>) | undefined;
afterEach(async () => { await close?.(); close = undefined; });

const email = (over: Record<string, unknown> = {}) => ({
  source: "gmail", externalId: "m1", type: "email" as const, occurredAt: "2026-12-01T09:00:00Z",
  subject: "견적 문의", text: "안녕하세요, 견적 부탁드립니다.",
  participants: [{ name: "김하늘", email: "haneul@acme-corp.example" }, { name: "나", email: "me@mysales.example" }],
  ...over,
});

describe("IngestPipeline", () => {
  it("메일 하나로 회사·고객·활동을 자동 생성하고 담당자 본인은 고객으로 만들지 않는다", async () => {
    const app = await memoryApp(undefined, { ABCRM_INTERNAL_DOMAINS: "mysales.example" }); close = app.close;
    const r = await app.pipeline.ingest(email());
    expect(r.status).toBe("created");
    expect(r.contactIds).toHaveLength(1);
    const co = await app.store.findCompanyByDomain("acme-corp.example");
    expect(co?.name).toBe("Acme-corp");
    const contact = await app.store.findContactByEmail("haneul@acme-corp.example");
    expect(contact?.company_id).toBe(co?.id);
    expect(await app.store.findContactByEmail("me@mysales.example")).toBeNull();
    const tl = await app.store.timeline({ companyId: co!.id });
    expect(tl).toHaveLength(1);
    expect(tl[0].participants).toEqual(["김하늘"]);
  });

  it("같은 메일은 두 번 기록하지 않는다", async () => {
    const app = await memoryApp(); close = app.close;
    await app.pipeline.ingest(email());
    const again = await app.pipeline.ingest(email());
    expect(again.status).toBe("duplicate");
    expect(await app.store.timeline({})).toHaveLength(1);
  });

  it("사내끼리만 오간 메일, 자동 발송 메일, 뉴스레터는 거른다", async () => {
    const app = await memoryApp(undefined, { ABCRM_INTERNAL_DOMAINS: "mysales.example" }); close = app.close;
    const internal = await app.pipeline.ingest(email({ externalId: "i", participants: [{ email: "boss@mysales.example" }] }));
    expect(internal).toMatchObject({ status: "skipped", reason: "internal_only" });
    const bot = await app.pipeline.ingest(email({ externalId: "b", participants: [{ email: "no-reply@saas.example" }] }));
    expect(bot).toMatchObject({ status: "skipped", reason: "automated_sender" });
    const news = await app.pipeline.ingest(email({ externalId: "n", participants: [{ email: "editor@news.example" }], text: "이번 호 소식. 수신거부는 여기" }));
    expect(news).toMatchObject({ status: "skipped", reason: "not_sales_relevant" });
  });

  it("약속한 일을 할 일로 뽑는다", async () => {
    const app = await memoryApp(); close = app.close;
    const r = await app.pipeline.ingest(email({ text: "미팅 감사합니다. 다음 주까지 견적서를 보내드리겠습니다." }));
    expect(r.taskIds).toHaveLength(1);
    const tasks = await app.store.listTasks();
    expect(tasks[0].title).toContain("보내드리겠습니다");
    expect(tasks[0].company_name).toBe("Acme-corp");
  });

  it("딜 신호가 있으면 딜을 만들고, 이후 변화는 바로 바꾸지 않고 제안으로 남긴다", async () => {
    const ex = new ScriptedExtractor((input) =>
      input.text.includes("계약")
        ? { deal_signal: { deal_name: null, stage: "negotiation", amount: 50000000, close_date: null, reason: "계약 조건 협의 시작" } }
        : { company_name: "에이크미", deal_signal: { deal_name: "에이크미 도입", stage: "lead", amount: null, close_date: null, reason: "견적 문의" } },
    );
    const app = await memoryApp(ex); close = app.close;
    const first = await app.pipeline.ingest(email());
    const deal = await app.store.getDeal(first.dealId!);
    expect(deal).toMatchObject({ name: "에이크미 도입", stage: "lead", company_name: "에이크미" });

    const second = await app.pipeline.ingest(email({ externalId: "m2", text: "계약 조건을 협의하고 싶습니다. 5천만원 규모입니다." }));
    expect(second.dealId).toBe(first.dealId);
    expect((await app.store.getDeal(first.dealId!))!.stage).toBe("lead"); // 자동으로 바뀌지 않음
    const sugg = await app.store.pendingSuggestions(first.dealId!);
    expect(sugg.map((s) => [s.field, s.value]).sort()).toEqual([["amount", "50000000"], ["stage", "negotiation"]]);
  });

  it("전화번호로 같은 사람을 찾고 비어 있는 정보만 채운다", async () => {
    const app = await memoryApp(); close = app.close;
    await app.pipeline.ingest(email({ participants: [{ name: "김하늘", email: "haneul@acme-corp.example", phone: "010-1111-2222" }] }));
    await app.pipeline.ingest({
      source: "recording", externalId: "c1", type: "call", occurredAt: "2026-12-02T09:00:00Z",
      text: "통화 내용", participants: [{ name: "다른이름", phone: "01011112222" }],
    });
    const contacts = (await app.store.search("acme")).contacts;
    expect(contacts).toHaveLength(1);
    expect(contacts[0].name).toBe("김하늘");
    expect(await app.store.timeline({ contactId: contacts[0].id })).toHaveLength(2);
  });

  it("추출기가 실패해도 규칙 기반으로 기록은 남긴다", async () => {
    const app = await memoryApp({ name: "broken", extract: async () => { throw new Error("API down"); } }); close = app.close;
    const r = await app.pipeline.ingest(email());
    expect(r.status).toBe("created");
  });
});
