import { defaultExtractor, type Extractor } from "./ai/extractor.js";
import { CrmStore } from "./crm/store.js";
import { openDb, type DbOptions } from "./db/client.js";
import { startSyncLoop, upcomingFromCalendar } from "./connectors/sync.js";
import { transcriberFromEnv } from "./connectors/stt.js";
import type { ServerDeps } from "./mcp/server.js";
import { IngestPipeline } from "./pipeline/ingest.js";

const list = (v?: string) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);

/** 환경변수로 설정된 앱 구성 요소를 한 번에 만든다 */
export async function createApp(opts: DbOptions & { extractor?: Extractor; workspaceId?: string } = {}) {
  const db = await openDb(opts);
  const store = new CrmStore(db, opts.workspaceId ?? process.env.ABCRM_WORKSPACE ?? "default");
  await store.init();
  const pipeline = new IngestPipeline(store, opts.extractor ?? defaultExtractor(), {
    internalDomains: list(process.env.ABCRM_INTERNAL_DOMAINS),
    ownerEmails: list(process.env.ABCRM_OWNER_EMAILS),
    ownerName: process.env.ABCRM_OWNER_NAME,
  });
  const deps: ServerDeps = {
    transcriber: transcriberFromEnv(),
    upcomingMeetings: async (hours) => ((await store.activeConnections("gcal")).length ? upcomingFromCalendar(store, hours) : []),
  };
  let stopSync: (() => void) | undefined;
  /** ABCRM_SYNC_MINUTES 가 있으면 서버와 함께 주기적으로 자동 수집 */
  const startBackgroundSync = () => {
    const minutes = Number(process.env.ABCRM_SYNC_MINUTES ?? 0);
    if (minutes > 0 || process.env.ABCRM_RECORDINGS_DIR) stopSync = startSyncLoop(store, pipeline, minutes > 0 ? minutes : 1);
  };
  return { db, store, pipeline, deps, startBackgroundSync, close: async () => { stopSync?.(); await db.close(); } };
}
