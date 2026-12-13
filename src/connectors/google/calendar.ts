import type { RawActivity } from "../../pipeline/ingest.js";
import type { GoogleApi } from "./client.js";

const BASE = "https://www.googleapis.com/calendar/v3/calendars/primary/events";

export interface CalendarEvent {
  id: string;
  status?: string;
  summary?: string;
  description?: string;
  location?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  attendees?: { email: string; displayName?: string; self?: boolean; responseStatus?: string; resource?: boolean }[];
  organizer?: { email?: string; self?: boolean };
  hangoutLink?: string;
}

/**
 * 캘린더 동기화. cursor = 지난번에 어디까지 봤는지(ISO 시각).
 * 이미 끝난 미팅만 활동으로 남긴다. 아직 끝나지 않은 미팅은 다음 동기화 때 다시 조회된다
 * (Calendar API의 timeMin은 '종료 시각' 기준으로 거른다).
 */
export async function syncCalendar(api: GoogleApi, cursor: string | null, now = new Date()) {
  const timeMin = cursor ?? new Date(now.getTime() - 30 * 864e5).toISOString();
  const timeMax = now.toISOString();
  const events: CalendarEvent[] = [];
  let pageToken: string | undefined;
  do {
    const page = await api.get<{ items?: CalendarEvent[]; nextPageToken?: string }>(BASE, {
      timeMin, timeMax, singleEvents: true, orderBy: "startTime", maxResults: 250, pageToken,
    });
    events.push(...(page.items ?? []));
    pageToken = page.nextPageToken;
  } while (pageToken);

  const activities = events
    .filter((e) => {
      const end = e.end?.dateTime ?? e.end?.date;
      return end && new Date(end) <= now;
    })
    .map(eventToActivity)
    .filter((a): a is RawActivity => a !== null);
  return { cursor: timeMax, activities };
}

export function eventToActivity(e: CalendarEvent): RawActivity | null {
  if (e.status === "cancelled") return null;
  const me = e.attendees?.find((a) => a.self);
  if (me?.responseStatus === "declined") return null;
  // 참석자가 없는 개인 일정, 종일 일정은 영업 미팅이 아니다
  if (!e.start?.dateTime) return null;
  const others = (e.attendees ?? []).filter((a) => !a.self && !a.resource && a.responseStatus !== "declined");
  if (others.length === 0) return null;

  const lines = [
    `미팅: ${e.summary ?? "(제목 없음)"}`,
    `시간: ${e.start.dateTime} ~ ${e.end?.dateTime ?? ""}`,
    e.location ? `장소: ${e.location}` : "",
    e.hangoutLink ? `온라인: ${e.hangoutLink}` : "",
    `참석자: ${others.map((a) => a.displayName ? `${a.displayName} <${a.email}>` : a.email).join(", ")}`,
    e.description ? `\n설명:\n${e.description.replace(/<[^>]+>/g, " ")}` : "",
  ].filter(Boolean);

  return {
    source: "gcal",
    externalId: e.id,
    type: "meeting",
    occurredAt: new Date(e.start.dateTime).toISOString(),
    subject: e.summary,
    text: lines.join("\n"),
    participants: others.map((a) => ({ name: a.displayName, email: a.email.toLowerCase() })),
  };
}

/** 다가오는 외부 미팅 (미팅 브리핑용) */
export async function upcomingMeetings(api: GoogleApi, hours = 48, now = new Date()) {
  const page = await api.get<{ items?: CalendarEvent[] }>(BASE, {
    timeMin: now.toISOString(), timeMax: new Date(now.getTime() + hours * 3600e3).toISOString(),
    singleEvents: true, orderBy: "startTime", maxResults: 50,
  });
  return (page.items ?? [])
    .map((e) => ({ event: e, activity: eventToActivity(e) }))
    .filter((x) => x.activity)
    .map(({ event, activity }) => ({
      id: event.id, title: event.summary ?? null, start: event.start?.dateTime ?? null,
      attendees: activity!.participants,
    }));
}
