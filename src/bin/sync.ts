#!/usr/bin/env node
// 연결된 채널을 동기화한다. --watch 를 주면 ABCRM_SYNC_MINUTES(기본 5)분마다 반복.
import { createApp } from "../app.js";
import { runAttentionRules } from "../crm/attention.js";
import { startSyncLoop, syncAll, syncRecordings } from "../connectors/sync.js";

const app = await createApp();
if (process.argv.includes("--watch")) {
  const minutes = Number(process.env.ABCRM_SYNC_MINUTES ?? 5);
  console.log(`${minutes}분마다 동기화합니다. 종료: Ctrl+C`);
  startSyncLoop(app.store, app.pipeline, minutes);
  setInterval(() => {}, 1 << 30);
} else {
  const reports = await syncAll(app.store, app.pipeline);
  const files = await syncRecordings(app.store, app.pipeline);
  for (const f of files ?? []) console.log(`녹음 ${f.file}: ${f.status}${f.reason ? ` (${f.reason})` : ""}`);
  const att = await runAttentionRules(app.store);
  console.log(`알림: 답장 필요 +${att.reply_tasks_created}, 정체 딜 +${att.stale_deal_tasks_created}, 자동 완료 ${att.reply_tasks_closed + att.stale_deal_tasks_closed}`);
  if (reports.length === 0 && !files) console.log("연결된 채널이 없습니다. 먼저 'npm run connect:google'을 실행하세요.");
  for (const r of reports) {
    console.log(`${r.channel} (${r.account}): 가져옴 ${r.fetched}, 기록 ${r.created}, 중복 ${r.duplicate}, 제외 ${r.skipped}${r.error ? `, 오류: ${r.error}` : ""}`);
  }
  await app.close();
}
