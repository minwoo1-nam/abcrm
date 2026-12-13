import { runAttentionRules } from "../crm/attention.js";
import type { CrmStore } from "../crm/store.js";
import type { IngestPipeline, IngestResult } from "../pipeline/ingest.js";
import { GoogleApiError, googleApiFromSecret, type GoogleApi } from "./google/client.js";
import { syncCalendar, upcomingMeetings } from "./google/calendar.js";
import { syncGmail } from "./google/gmail.js";
import { registerRecordingsDir, scanRecordings, type Transcriber } from "./recordings.js";
import { transcriberFromEnv } from "./stt.js";

export type ApiFactory = (sealedSecret: string) => GoogleApi;

export interface ChannelSyncReport {
  channel: string;
  account: string;
  fetched: number;
  created: number;
  duplicate: number;
  skipped: number;
  error?: string;
}

/** 연결된 모든 채널을 한 번 동기화한다 */
export async function syncAll(store: CrmStore, pipeline: IngestPipeline, apiFactory: ApiFactory = googleApiFromSecret) {
  const reports: ChannelSyncReport[] = [];
  for (const conn of await store.activeConnections()) {
    if (conn.channel !== "gmail" && conn.channel !== "gcal") continue;
    const report: ChannelSyncReport = { channel: conn.channel, account: conn.account, fetched: 0, created: 0, duplicate: 0, skipped: 0 };
    try {
      if (!conn.secret) throw new Error("연결 정보가 없습니다. 다시 연결해 주세요.");
      const api = apiFactory(conn.secret);
      const result =
        conn.channel === "gmail" ? await syncGmail(api, conn.sync_cursor)
        : conn.channel === "gcal" ? await syncCalendar(api, conn.sync_cursor)
        : null;
      if (!result) continue;
      report.fetched = result.activities.length;
      for (const a of result.activities) {
        const r: IngestResult = await pipeline.ingest(a);
        report[r.status === "created" ? "created" : r.status === "duplicate" ? "duplicate" : "skipped"]++;
      }
      await store.markSynced(conn.id, result.cursor);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // 401/invalid_grant = 사용자가 권한을 끊음 → 다시 연결할 때까지 멈춘다
      const fatal = (err instanceof GoogleApiError && err.status === 401) || /invalid_grant/.test(msg);
      await store.markSyncError(conn.id, msg, fatal);
      report.error = msg;
    }
    reports.push(report);
  }
  return reports;
}

/** 연결된 캘린더의 다가오는 외부 미팅 */
export async function upcomingFromCalendar(store: CrmStore, hours = 48, apiFactory: ApiFactory = googleApiFromSecret) {
  const out = [];
  for (const conn of await store.activeConnections("gcal")) {
    if (!conn.secret) continue;
    out.push(...(await upcomingMeetings(apiFactory(conn.secret), hours)));
  }
  return out.sort((a, b) => (a.start ?? "").localeCompare(b.start ?? ""));
}

/** ABCRM_RECORDINGS_DIR 폴더의 새 녹음·녹취 파일을 기록한다 */
export async function syncRecordings(store: CrmStore, pipeline: IngestPipeline, dir = process.env.ABCRM_RECORDINGS_DIR, transcriber: Transcriber | undefined = transcriberFromEnv()) {
  if (!dir) return null;
  await registerRecordingsDir(store, dir);
  const conn = (await store.activeConnections("recording")).find((c) => c.account === dir);
  try {
    const files = await scanRecordings(dir, pipeline, transcriber);
    if (conn) await store.markSynced(conn.id, null);
    return files;
  } catch (err) {
    if (conn) await store.markSyncError(conn.id, err instanceof Error ? err.message : String(err));
    throw err;
  }
}

/** 서버와 함께 주기적으로 동기화 (ABCRM_SYNC_MINUTES) */
export function startSyncLoop(store: CrmStore, pipeline: IngestPipeline, minutes: number, apiFactory?: ApiFactory) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const reports = await syncAll(store, pipeline, apiFactory);
      for (const r of reports) {
        if (r.error || r.created) console.error(`[abcrm] sync ${r.channel}/${r.account}: +${r.created}${r.error ? ` error: ${r.error}` : ""}`);
      }
      for (const f of (await syncRecordings(store, pipeline)) ?? []) {
        if (f.status !== "duplicate") console.error(`[abcrm] recording ${f.file}: ${f.status}${f.reason ? ` (${f.reason})` : ""}`);
      }
      const att = await runAttentionRules(store);
      if (att.reply_tasks_created || att.stale_deal_tasks_created) console.error(`[abcrm] attention`, att);
    } catch (e) {
      console.error("[abcrm] sync failed", e);
    } finally {
      running = false;
    }
  };
  void tick();
  const timer = setInterval(tick, minutes * 60_000);
  timer.unref();
  return () => clearInterval(timer);
}
