import { createHash } from "node:crypto";
import { readdir, readFile, stat } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import type { CrmStore } from "../crm/store.js";
import type { IngestPipeline, IngestResult, RawActivity } from "../pipeline/ingest.js";

export const TEXT_EXTS = new Set([".txt", ".md", ".vtt", ".srt"]);
export const AUDIO_EXTS = new Set([".m4a", ".mp3", ".wav", ".amr", ".3gp", ".ogg", ".webm", ".aac", ".mp4"]);

/** 음성 → 텍스트 변환기. 공급자(STT)는 설정으로 바꿔 끼운다 */
export interface Transcriber {
  readonly name: string;
  transcribe(file: { path: string; data: Buffer; filename: string }): Promise<string>;
}

export interface RecordingMeta {
  type: "call" | "meeting";
  occurredAt?: string;
  name?: string;
  phone?: string;
  title?: string;
}

/**
 * 파일 이름에서 날짜·상대방·전화번호를 읽는다. 흔한 형식:
 * - 삼성 통화녹음: "통화 녹음 김하늘_241213_143000.m4a", "Call recording 김하늘_241213_143000.m4a"
 * - 전화번호: "통화 녹음 01012345678_241213_143000.m4a"
 * - 직접 이름 붙인 파일: "2026-12-13 1430 한빛물류 미팅.txt", "meeting_2026-12-13_한빛물류.vtt"
 */
export function parseRecordingName(filename: string, mtime?: Date): RecordingMeta {
  const base = basename(filename, extname(filename)).replace(/\s+/g, " ").trim();
  const meta: RecordingMeta = { type: /미팅|회의|meeting/i.test(base) ? "meeting" : "call" };

  const samsung = base.match(/^(?:통화 ?녹음|Call recording)\s+(.+?)_(\d{6})_(\d{6})$/i);
  if (samsung) {
    const [, who, d, t] = samsung;
    meta.type = "call";
    meta.occurredAt = kstToIso(`20${d.slice(0, 2)}-${d.slice(2, 4)}-${d.slice(4, 6)}`, `${t.slice(0, 2)}:${t.slice(2, 4)}:${t.slice(4, 6)}`);
    if (/^[\d\-+ ]{8,}$/.test(who)) meta.phone = who.replace(/\s/g, "");
    else meta.name = who.trim();
    return meta;
  }

  const date = base.match(/(\d{4})[-.](\d{2})[-.](\d{2})/);
  if (date) {
    const time = base.slice(date.index! + date[0].length).match(/^[ _T]?(\d{2}):?(\d{2})(?!\d)/);
    meta.occurredAt = kstToIso(`${date[1]}-${date[2]}-${date[3]}`, time ? `${time[1]}:${time[2]}:00` : "09:00:00");
  } else if (mtime) {
    meta.occurredAt = mtime.toISOString();
  }
  const phone = base.match(/01[016789][- ]?\d{3,4}[- ]?\d{4}/);
  if (phone) meta.phone = phone[0];
  const title = base
    .replace(/(\d{4})[-.](\d{2})[-.](\d{2})([ _T]?\d{2}:?\d{2})?/, "")
    .replace(/01[016789][- ]?\d{3,4}[- ]?\d{4}/, "")
    .replace(/^(meeting|call|통화|미팅)[ _]/i, "")
    .replace(/[_]+/g, " ")
    .trim();
  if (title) meta.title = title;
  return meta;
}

function kstToIso(date: string, time: string) {
  // 녹음 앱은 기기 시각(한국 표준시)으로 이름을 붙인다. ABCRM_TZ_OFFSET으로 바꿀 수 있다
  const offset = process.env.ABCRM_TZ_OFFSET ?? "+09:00";
  return new Date(`${date}T${time}${offset}`).toISOString();
}

/** WebVTT·SRT 자막에서 시간 표시를 지우고 대사만 남긴다 */
export function cleanTranscript(text: string, ext: string) {
  if (ext !== ".vtt" && ext !== ".srt") return text.trim();
  return text
    .split(/\r?\n/)
    .filter((l) => l.trim() && l.trim() !== "WEBVTT" && !/^\d+$/.test(l.trim()) && !/-->/.test(l) && !/^NOTE\b/.test(l))
    .join("\n")
    .trim();
}

export interface RecordingFileResult {
  file: string;
  status: IngestResult["status"] | "error" | "needs_transcriber";
  activityId?: string;
  reason?: string;
}

/**
 * 녹음·녹취 폴더를 훑어 새 파일을 기록한다. 파일 내용의 해시를 ID로 써서
 * 같은 파일은 이름이 바뀌어도 한 번만 남는다.
 */
export async function scanRecordings(
  dir: string,
  pipeline: IngestPipeline,
  transcriber?: Transcriber,
): Promise<RecordingFileResult[]> {
  const results: RecordingFileResult[] = [];
  const entries = (await readdir(dir, { withFileTypes: true })).filter((e) => e.isFile() && !e.name.startsWith("."));
  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const e of entries) {
    const path = join(dir, e.name);
    const ext = extname(e.name).toLowerCase();
    if (!TEXT_EXTS.has(ext) && !AUDIO_EXTS.has(ext)) continue;
    try {
      const data = await readFile(path);
      const externalId = createHash("sha256").update(data).digest("hex").slice(0, 32);
      if (await pipeline.store.findActivity("recording", externalId)) {
        results.push({ file: e.name, status: "duplicate" });
        continue;
      }
      let text: string;
      if (TEXT_EXTS.has(ext)) {
        text = cleanTranscript(data.toString("utf8"), ext);
      } else {
        if (!transcriber) {
          results.push({ file: e.name, status: "needs_transcriber", reason: "음성 파일 변환(STT)이 설정되지 않았습니다" });
          continue;
        }
        text = (await transcriber.transcribe({ path, data, filename: e.name })).trim();
      }
      if (!text) {
        results.push({ file: e.name, status: "skipped", reason: "empty" });
        continue;
      }
      const meta = parseRecordingName(e.name, (await stat(path)).mtime);
      const raw: RawActivity = {
        source: "recording",
        externalId,
        type: meta.type,
        occurredAt: meta.occurredAt ?? new Date().toISOString(),
        subject: meta.title ?? e.name,
        text,
        participants: meta.name || meta.phone ? [{ name: meta.name, phone: meta.phone }] : [],
      };
      const r = await pipeline.ingest(raw);
      results.push({ file: e.name, status: r.status, activityId: r.activityId, reason: r.reason });
    } catch (err) {
      results.push({ file: e.name, status: "error", reason: err instanceof Error ? err.message : String(err) });
    }
  }
  return results;
}

/** 폴더 연결 기록 (sync_status에 보이도록) */
export async function registerRecordingsDir(store: CrmStore, dir: string) {
  await store.upsertConnection({ channel: "recording", account: dir });
}
