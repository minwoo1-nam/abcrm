import type { RawActivity } from "../../pipeline/ingest.js";
import { GoogleApiError, type GoogleApi } from "./client.js";

const BASE = "https://gmail.googleapis.com/gmail/v1/users/me";

interface MessagePart {
  mimeType?: string;
  body?: { data?: string };
  parts?: MessagePart[];
  headers?: { name: string; value: string }[];
}
export interface GmailMessage {
  id: string;
  threadId: string;
  historyId?: string;
  internalDate?: string;
  labelIds?: string[];
  payload?: MessagePart;
}

/** 처음 연결 시 가져올 기간과 제외할 메일 */
const INITIAL_QUERY = "newer_than:30d -category:promotions -category:social -category:forums -in:chats";
const SKIP_LABELS = new Set(["SPAM", "TRASH", "DRAFT", "CATEGORY_PROMOTIONS", "CATEGORY_SOCIAL", "CATEGORY_FORUMS"]);

export interface GmailSyncResult {
  cursor: string;
  activities: RawActivity[];
}

/**
 * Gmail 증분 동기화.
 * - cursor 없음: 최근 30일 메일을 가져오고 현재 historyId를 cursor로 저장
 * - cursor 있음: history.list로 그 이후 추가된 메일만 가져온다
 * - cursor가 너무 오래돼 404가 나면 최근 30일로 다시 시작 (중복은 파이프라인이 거른다)
 */
export async function syncGmail(api: GoogleApi, cursor: string | null, maxMessages = 500): Promise<GmailSyncResult> {
  let ids: string[] = [];
  let newCursor: string;
  if (cursor) {
    try {
      const r = await collectHistory(api, cursor, maxMessages);
      ids = r.ids;
      newCursor = r.historyId;
    } catch (e) {
      if (e instanceof GoogleApiError && e.status === 404) return syncGmail(api, null, maxMessages);
      throw e;
    }
  } else {
    const profile = await api.get<{ historyId: string }>(`${BASE}/profile`);
    newCursor = profile.historyId;
    let pageToken: string | undefined;
    do {
      const page = await api.get<{ messages?: { id: string }[]; nextPageToken?: string }>(`${BASE}/messages`, {
        q: INITIAL_QUERY, maxResults: 100, pageToken,
      });
      ids.push(...(page.messages ?? []).map((m) => m.id));
      pageToken = page.nextPageToken;
    } while (pageToken && ids.length < maxMessages);
  }

  const activities: RawActivity[] = [];
  for (const id of ids.slice(0, maxMessages)) {
    const msg = await api.get<GmailMessage>(`${BASE}/messages/${id}`, { format: "full" });
    const act = gmailToActivity(msg);
    if (act) activities.push(act);
  }
  // 오래된 것부터 넣어야 딜 단계 제안이 시간 순서대로 쌓인다
  activities.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
  return { cursor: newCursor, activities };
}

async function collectHistory(api: GoogleApi, startHistoryId: string, max: number) {
  const ids = new Set<string>();
  let pageToken: string | undefined;
  let historyId = startHistoryId;
  do {
    const page = await api.get<{
      history?: { messagesAdded?: { message: { id: string; labelIds?: string[] } }[] }[];
      historyId: string;
      nextPageToken?: string;
    }>(`${BASE}/history`, { startHistoryId, historyTypes: "messageAdded", pageToken, maxResults: 500 });
    for (const h of page.history ?? []) {
      for (const m of h.messagesAdded ?? []) {
        if (!(m.message.labelIds ?? []).some((l) => SKIP_LABELS.has(l))) ids.add(m.message.id);
      }
    }
    historyId = page.historyId;
    pageToken = page.nextPageToken;
  } while (pageToken && ids.size < max);
  return { ids: [...ids], historyId };
}

export function gmailToActivity(msg: GmailMessage): RawActivity | null {
  if ((msg.labelIds ?? []).some((l) => SKIP_LABELS.has(l))) return null;
  const headers = new Map((msg.payload?.headers ?? []).map((h) => [h.name.toLowerCase(), h.value]));
  // 메일링 리스트·대량 발송은 영업 활동이 아니다
  if (headers.has("list-unsubscribe") || headers.has("list-id") || /bulk|list/i.test(headers.get("precedence") ?? "")) return null;

  const participants = [
    ...parseAddresses(headers.get("from")),
    ...parseAddresses(headers.get("to")),
    ...parseAddresses(headers.get("cc")),
  ];
  const seen = new Set<string>();
  const unique = participants.filter((p) => (seen.has(p.email) ? false : (seen.add(p.email), true)));

  const text = stripQuoted(extractText(msg.payload) ?? "");
  if (!text.trim() && !headers.get("subject")) return null;
  const occurredAt = msg.internalDate
    ? new Date(Number(msg.internalDate)).toISOString()
    : new Date(headers.get("date") ?? Date.now()).toISOString();

  return {
    source: "gmail",
    externalId: msg.id,
    type: "email",
    occurredAt,
    subject: headers.get("subject") ?? undefined,
    text: `보낸 사람: ${headers.get("from") ?? ""}\n받는 사람: ${headers.get("to") ?? ""}\n\n${text}`.slice(0, 20000),
    participants: unique,
    direction: (msg.labelIds ?? []).includes("SENT") ? "outbound" : "inbound",
  };
}

/** "홍길동 <a@b.com>, c@d.com" → [{name, email}] */
export function parseAddresses(value?: string): { name?: string; email: string }[] {
  if (!value) return [];
  const out: { name?: string; email: string }[] = [];
  const re = /(?:"?([^"<>,]*?)"?\s*)?<([^<>\s]+@[^<>\s]+)>|([^\s<>,;"]+@[^\s<>,;"]+)/g;
  for (const m of value.matchAll(re)) {
    const email = (m[2] ?? m[3]).toLowerCase();
    const name = m[1]?.trim() || undefined;
    out.push(name ? { name, email } : { email });
  }
  return out;
}

function decode(data: string) {
  return Buffer.from(data.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8");
}

export function extractText(part?: MessagePart): string | null {
  if (!part) return null;
  if (part.mimeType === "text/plain" && part.body?.data) return decode(part.body.data);
  for (const p of part.parts ?? []) {
    const t = extractText(p);
    if (t) return t;
  }
  if (part.mimeType === "text/html" && part.body?.data) return htmlToText(decode(part.body.data));
  for (const p of part.parts ?? []) {
    if (p.mimeType === "text/html" && p.body?.data) return htmlToText(decode(p.body.data));
  }
  return null;
}

function htmlToText(html: string) {
  return html
    .replace(/<(style|script)[\s\S]*?<\/\1>/gi, "")
    .replace(/<br\s*\/?>|<\/p>|<\/div>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** 답장 메일에서 인용된 이전 메일을 잘라 이번 메일 내용만 남긴다 */
export function stripQuoted(text: string) {
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  for (const line of lines) {
    if (/^On .+wrote:$/.test(line.trim()) || /^\d{4}(년|[.\-/]).*작성:?$/.test(line.trim()) || /^-{2,}\s*(Original Message|원본 메일|원본 메시지)/i.test(line.trim())) break;
    if (line.startsWith(">")) continue;
    out.push(line);
  }
  return out.join("\n").trim();
}
