import { afterEach, describe, expect, it } from "vitest";
import { GoogleApiError, type GoogleApi } from "../src/connectors/google/client.js";
import { eventToActivity, syncCalendar } from "../src/connectors/google/calendar.js";
import { gmailToActivity, parseAddresses, stripQuoted, syncGmail, type GmailMessage } from "../src/connectors/google/gmail.js";
import { openSecret, sealSecret } from "../src/connectors/secrets.js";
import { syncAll } from "../src/connectors/sync.js";
import { memoryApp } from "./helpers.js";

const b64 = (s: string) => Buffer.from(s).toString("base64url");
const msg = (id: string, over: Partial<{ from: string; to: string; subject: string; body: string; date: number; headers: Record<string, string>; labels: string[] }> = {}): GmailMessage => ({
  id, threadId: id, internalDate: String(over.date ?? Date.parse("2026-12-01T09:00:00Z")), labelIds: over.labels ?? ["INBOX"],
  payload: {
    mimeType: "multipart/alternative",
    headers: Object.entries({ From: over.from ?? "김하늘 <haneul@acme-corp.example>", To: over.to ?? "me@mysales.example", Subject: over.subject ?? "견적 문의", ...over.headers })
      .map(([name, value]) => ({ name, value })),
    parts: [
      { mimeType: "text/plain", body: { data: b64(over.body ?? "견적서를 보내주실 수 있나요?\n\n> 이전 메일 인용") } },
      { mimeType: "text/html", body: { data: b64("<p>html</p>") } },
    ],
  },
});

/** URL별 응답을 정해 두는 가짜 Google API */
function fakeApi(routes: Record<string, (params: Record<string, unknown>) => unknown>): GoogleApi & { calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    async get<T>(url: string, params: Record<string, unknown> = {}) {
      calls.push(url);
      const key = Object.keys(routes).find((k) => url.endsWith(k));
      if (!key) throw new GoogleApiError(404, `no route ${url}`);
      return routes[key](params) as T;
    },
  };
}

describe("Gmail 변환", () => {
  it("주소 파싱", () => {
    expect(parseAddresses('"김하늘" <Haneul@Acme.example>, b@c.example')).toEqual([
      { name: "김하늘", email: "haneul@acme.example" }, { email: "b@c.example" },
    ]);
  });
  it("인용된 이전 메일은 잘라낸다", () => {
    expect(stripQuoted("네 확인했습니다.\n\nOn Mon, Dec 1, 2026 at 9:00 AM Kim wrote:\n> 이전")).toBe("네 확인했습니다.");
    expect(stripQuoted("좋습니다.\n2026년 12월 1일 (월) 오전 9:00, 김하늘님이 작성:\n이전")).toBe("좋습니다.");
  });
  it("메일을 활동으로 바꾸고, 대량 발송·프로모션은 버린다", () => {
    const a = gmailToActivity(msg("m1"))!;
    expect(a).toMatchObject({ source: "gmail", externalId: "m1", type: "email", subject: "견적 문의", occurredAt: "2026-12-01T09:00:00.000Z" });
    expect(a.participants.map((p) => p.email)).toEqual(["haneul@acme-corp.example", "me@mysales.example"]);
    expect(a.text).toContain("견적서를 보내주실 수 있나요?");
    expect(a.text).not.toContain("이전 메일 인용");
    expect(gmailToActivity(msg("m2", { headers: { "List-Unsubscribe": "<mailto:x>" } }))).toBeNull();
    expect(gmailToActivity(msg("m3", { labels: ["CATEGORY_PROMOTIONS"] }))).toBeNull();
  });
});

describe("Gmail 동기화", () => {
  it("처음엔 최근 메일 전체, 다음엔 history로 새 메일만 가져온다", async () => {
    const api = fakeApi({
      "/profile": () => ({ historyId: "100" }),
      "/messages": () => ({ messages: [{ id: "m1" }] }),
      "/messages/m1": () => msg("m1"),
      "/messages/m2": () => msg("m2", { subject: "Re: 견적 문의", date: Date.parse("2026-12-02T09:00:00Z") }),
      "/history": (p) => {
        expect(p.startHistoryId).toBe("100");
        return { historyId: "120", history: [{ messagesAdded: [{ message: { id: "m2", labelIds: ["INBOX"] } }, { message: { id: "spam", labelIds: ["SPAM"] } }] }] };
      },
    });
    const first = await syncGmail(api, null);
    expect(first.cursor).toBe("100");
    expect(first.activities.map((a) => a.externalId)).toEqual(["m1"]);
    const next = await syncGmail(api, first.cursor);
    expect(next.cursor).toBe("120");
    expect(next.activities.map((a) => a.externalId)).toEqual(["m2"]);
  });

  it("history가 만료되면(404) 처음부터 다시 가져온다", async () => {
    const api = fakeApi({
      "/history": () => { throw new GoogleApiError(404, "expired"); },
      "/profile": () => ({ historyId: "999" }),
      "/messages": () => ({ messages: [] }),
    });
    expect(await syncGmail(api, "1")).toEqual({ cursor: "999", activities: [] });
  });
});

describe("Calendar", () => {
  const ev = (over: Record<string, unknown> = {}) => ({
    id: "e1", status: "confirmed", summary: "한빛물류 미팅",
    start: { dateTime: "2026-12-01T10:00:00+09:00" }, end: { dateTime: "2026-12-01T11:00:00+09:00" },
    attendees: [{ email: "me@mysales.example", self: true, responseStatus: "accepted" }, { email: "Haneul@acme-corp.example", displayName: "김하늘" }],
    ...over,
  });
  it("외부 참석자가 있는 미팅만 활동이 된다", () => {
    expect(eventToActivity(ev())).toMatchObject({ source: "gcal", type: "meeting", participants: [{ name: "김하늘", email: "haneul@acme-corp.example" }] });
    expect(eventToActivity(ev({ attendees: [{ email: "me@x", self: true }] }))).toBeNull();
    expect(eventToActivity(ev({ start: { date: "2026-12-01" } }))).toBeNull();
    expect(eventToActivity(ev({ attendees: [{ email: "me@x", self: true, responseStatus: "declined" }, { email: "a@b.example" }] }))).toBeNull();
    expect(eventToActivity(ev({ status: "cancelled" }))).toBeNull();
  });
  it("끝난 미팅만 남기고, cursor는 이번 조회 끝 시각", async () => {
    const now = new Date("2026-12-01T03:30:00Z"); // 12:30 KST
    const api = fakeApi({ "/events": () => ({ items: [ev(), ev({ id: "e2", start: { dateTime: "2026-12-01T12:00:00+09:00" }, end: { dateTime: "2026-12-01T13:00:00+09:00" } })] }) });
    const r = await syncCalendar(api, null, now);
    expect(r.activities.map((a) => a.externalId)).toEqual(["e1"]);
    expect(r.cursor).toBe(now.toISOString());
  });
});

describe("연결 정보 암호화", () => {
  afterEach(() => { delete process.env.ABCRM_SECRET_KEY; });
  it("키가 있으면 암호화해서 저장하고 되돌린다", () => {
    process.env.ABCRM_SECRET_KEY = "k";
    const sealed = sealSecret("refresh-token");
    expect(sealed.startsWith("gcm:")).toBe(true);
    expect(sealed).not.toContain("refresh-token");
    expect(openSecret(sealed)).toBe("refresh-token");
  });
});

describe("syncAll", () => {
  it("연결된 Gmail·Calendar를 수집해 CRM에 남기고 커서를 저장한다", async () => {
    const app = await memoryApp(undefined, { ABCRM_INTERNAL_DOMAINS: "mysales.example" });
    try {
      await app.store.upsertConnection({ channel: "gmail", account: "me@mysales.example", secret: sealSecret("{}") });
      await app.store.upsertConnection({ channel: "gcal", account: "me@mysales.example", secret: sealSecret("{}") });
      const api = fakeApi({
        "/profile": () => ({ historyId: "100" }),
        "/messages": () => ({ messages: [{ id: "m1" }, { id: "m2" }] }),
        "/messages/m1": () => msg("m1", { body: "다음 주까지 견적서를 보내드리겠습니다." }),
        "/messages/m2": () => msg("m2", { from: "boss@mysales.example" }), // 사내 메일
        "/events": () => ({ items: [{ id: "e1", summary: "Acme 미팅", start: { dateTime: "2026-12-01T10:00:00+09:00" }, end: { dateTime: "2026-12-01T11:00:00+09:00" },
          attendees: [{ email: "me@mysales.example", self: true }, { email: "haneul@acme-corp.example", displayName: "김하늘" }] }] }),
      });
      const reports = await syncAll(app.store, app.pipeline, () => api);
      expect(reports.map((r) => [r.channel, r.created, r.skipped])).toEqual([["gcal", 1, 0], ["gmail", 1, 1]]);
      const co = await app.store.findCompanyByDomain("acme-corp.example");
      expect(await app.store.timeline({ companyId: co!.id })).toHaveLength(2);
      expect(await app.store.listTasks()).toHaveLength(1);
      const conns = await app.store.activeConnections();
      expect(conns.map((c) => c.sync_cursor)).toEqual([expect.any(String), "100"]);

      // 두 번째 동기화: 중복 없이
      const again = await syncAll(app.store, app.pipeline, () => fakeApi({
        "/history": () => ({ historyId: "100" }), "/events": () => ({ items: [] }),
      }));
      expect(again.every((r) => r.created === 0 && !r.error)).toBe(true);
    } finally {
      await app.close();
    }
  });

  it("권한이 끊기면(401) 연결을 오류 상태로 바꾸고 다음부터 건너뛴다", async () => {
    const app = await memoryApp();
    try {
      await app.store.upsertConnection({ channel: "gmail", account: "a", secret: sealSecret("{}") });
      const broken = fakeApi({ "/profile": () => { throw new GoogleApiError(401, "unauthorized"); } });
      const [r] = await syncAll(app.store, app.pipeline, () => broken);
      expect(r.error).toBe("unauthorized");
      expect(await app.store.activeConnections()).toHaveLength(0);
      expect((await app.store.connections())[0]).toMatchObject({ status: "error", last_error: "unauthorized" });
    } finally {
      await app.close();
    }
  });
});
