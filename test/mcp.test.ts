import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildServer } from "../src/mcp/server.js";
import { seed } from "../src/seed.js";
import { memoryApp } from "./helpers.js";

let client: Client;
let close: () => Promise<void>;

async function call(name: string, args: Record<string, unknown> = {}) {
  const res = await client.callTool({ name, arguments: args });
  const text = (res.content as { type: string; text: string }[])[0].text;
  if (res.isError) return { error: text };
  return JSON.parse(text);
}

beforeAll(async () => {
  const app = await memoryApp();
  await seed(app.store, app.pipeline);
  const server = buildServer(app.store, app.pipeline);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  client = new Client({ name: "test", version: "0" });
  await client.connect(b);
  close = async () => { await client.close(); await app.close(); };
});
afterAll(() => close());

describe("MCP server", () => {
  it("제안서의 도구 13개와 프롬프트 2개를 노출한다", async () => {
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      "complete_task", "draft_followup", "get_company", "get_contact", "get_timeline", "ingest_recording",
      "list_deals", "list_tasks", "log_activity", "meeting_brief", "search_crm", "sync_status", "update_deal",
    ]);
    const { prompts } = await client.listPrompts();
    expect(prompts.map((p) => p.name).sort()).toEqual(["daily_briefing", "weekly_pipeline_review"]);
  });

  it("샘플 데이터에서 회사 타임라인과 프로필을 조회한다", async () => {
    const found = await call("search_crm", { query: "한빛" });
    expect(found.deals[0].name).toBe("한빛물류 재고관리 자동화");
    const company = await call("get_company", { company_name: "Hanbit-logis" });
    expect(company.contacts.map((c: { name: string }) => c.name).sort()).toEqual(["김하늘", "박도윤"]);
    expect(company.recent_activities).toHaveLength(3);
    expect(company.open_tasks.length).toBeGreaterThanOrEqual(2);
    const contact = await call("get_contact", { email: "haneul.kim@hanbit-logis.example" });
    expect(contact.contact.phone).toBe("010-1234-5678");
  });

  it("뉴스레터는 기록되지 않았다", async () => {
    const status = await call("sync_status");
    expect(status.activities_by_source).toEqual([expect.objectContaining({ source: "seed", count: 4 })]);
  });

  it("오래 움직임 없는 딜을 찾는다", async () => {
    const stale = await call("list_deals", { stale_days: 14 });
    expect(stale.map((d: { name: string }) => d.name)).toEqual(["블루피크 정식 계약"]);
  });

  it("대화로 활동을 남기면 기존 회사 타임라인에 붙는다", async () => {
    const r = await call("log_activity", {
      text: "블루피크 이서준님과 통화. 내년 1월에 계약 일정 다시 잡기로 함. 1월 첫 주에 연락드리겠습니다.",
      type: "call", contact_email: "seojun.lee@bluepeak.example",
    });
    expect(r.status).toBe("created");
    expect(r.taskIds).toHaveLength(1);
    const tl = await call("get_timeline", { company_name: "Bluepeak" });
    expect(tl[0].type).toBe("call");
    expect((await call("list_deals", { stale_days: 14 }))).toEqual([]);
  });

  it("딜 단계 변경과 할 일 완료", async () => {
    const [deal] = await call("list_deals", { company_name: "Hanbit-logis" });
    const updated = await call("update_deal", { deal_id: deal.id, stage: "negotiation" });
    expect(updated.updated.stage).toBe("negotiation");
    const tasks = await call("list_tasks", { company_name: "Hanbit-logis" });
    expect(await call("complete_task", { task_id: tasks[0].id })).toEqual({ completed: tasks[0].id });
    expect(await call("list_tasks", { company_name: "Hanbit-logis" })).toHaveLength(tasks.length - 1);
  });

  it("미팅 브리핑과 후속 메일 재료를 모아 준다", async () => {
    const brief = await call("meeting_brief", { company_name: "Hanbit-logis" });
    expect(brief.relationship.activity_count).toBe(3);
    expect(brief.deals[0].amount).toBe("40000000");
    const draft = await call("draft_followup", { company_name: "Hanbit-logis", purpose: "할인 회신" });
    expect(draft.recipient.email).toMatch(/hanbit-logis\.example$/);
    expect(draft.last_activities.length).toBeGreaterThan(0);
  });

  it("녹취를 넣으면 같은 ID는 한 번만 기록한다", async () => {
    const args = { transcript: "박도윤 IT담당과 통화. ERP 연동 테스트 일정 확인 필요. 테스트 계정을 공유드리겠습니다.", type: "call",
      participants: [{ name: "박도윤", email: "doyun.park@hanbit-logis.example" }], external_id: "rec-001.m4a" };
    expect((await call("ingest_recording", args)).status).toBe("created");
    expect((await call("ingest_recording", args)).status).toBe("duplicate");
  });

  it("없는 대상은 오류로 알려준다", async () => {
    expect(await call("get_company", { company_name: "없는회사" })).toEqual({ error: "해당 회사를 찾지 못했습니다." });
  });
});

describe("meeting_brief (캘린더 연결)", () => {
  it("대상 없이 부르면 다가오는 외부 미팅마다 브리핑 재료를 준다", async () => {
    const app = await memoryApp();
    await seed(app.store, app.pipeline);
    const server = buildServer(app.store, app.pipeline, {
      upcomingMeetings: async () => [
        { id: "e9", title: "한빛물류 가격 협의", start: "2026-12-15T10:00:00+09:00", attendees: [{ email: "haneul.kim@hanbit-logis.example" }] },
        { id: "e10", title: "신규 문의", start: "2026-12-15T14:00:00+09:00", attendees: [{ email: "new@unknown.example" }] },
      ],
    });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    const c = new Client({ name: "t", version: "0" });
    await c.connect(b);
    const res = await c.callTool({ name: "meeting_brief", arguments: {} });
    const data = JSON.parse((res.content as { text: string }[])[0].text);
    expect(data.upcoming.map((u: { known: boolean }) => u.known)).toEqual([true, false]);
    expect(data.upcoming[0].deals[0].name).toBe("한빛물류 재고관리 자동화");
    await c.close();
    await app.close();
  });
});
