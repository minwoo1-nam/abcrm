import { defaultExtractor, type Extractor } from "./ai/extractor.js";
import { CrmStore } from "./crm/store.js";
import { openDb, type DbOptions } from "./db/client.js";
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
  return { db, store, pipeline, close: () => db.close() };
}
