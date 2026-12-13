import { mkdtemp, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanTranscript, parseRecordingName, scanRecordings } from "../src/connectors/recordings.js";
import { OpenAICompatibleTranscriber } from "../src/connectors/stt.js";
import { syncAll, syncRecordings } from "../src/connectors/sync.js";
import { memoryApp } from "./helpers.js";

let close: (() => Promise<void>) | undefined;
afterEach(async () => { await close?.(); close = undefined; });

describe("녹음 파일 이름 해석", () => {
  it("삼성 통화녹음 형식 (이름·전화번호)", () => {
    expect(parseRecordingName("통화 녹음 김하늘_241213_143000.m4a")).toEqual({ type: "call", name: "김하늘", occurredAt: "2024-12-13T05:30:00.000Z" });
    expect(parseRecordingName("Call recording 010-1234-5678_241213_090000.m4a")).toMatchObject({ phone: "010-1234-5678", occurredAt: "2024-12-13T00:00:00.000Z" });
  });
  it("직접 붙인 이름", () => {
    expect(parseRecordingName("2026-12-13 1430 한빛물류 미팅.txt")).toEqual({ type: "meeting", occurredAt: "2026-12-13T05:30:00.000Z", title: "한빛물류 미팅" });
    expect(parseRecordingName("call_2026-12-10_01098765432.vtt")).toMatchObject({ type: "call", phone: "01098765432" });
  });
  it("자막 형식은 대사만 남긴다", () => {
    expect(cleanTranscript("WEBVTT\n\n1\n00:00:01.000 --> 00:00:03.000\n안녕하세요\n\n2\n00:00:03.000 --> 00:00:05.000\n견적 건으로 연락드렸습니다", ".vtt"))
      .toBe("안녕하세요\n견적 건으로 연락드렸습니다");
  });
});

describe("녹음 폴더 수집", () => {
  it("녹취 텍스트와 음성 파일을 기록하고, 이름을 바꿔도 같은 파일은 다시 넣지 않는다", async () => {
    const app = await memoryApp(); close = app.close;
    await app.pipeline.ingest({ source: "seed", externalId: "x", type: "email", occurredAt: "2026-12-01T00:00:00Z", text: "문의",
      participants: [{ name: "김하늘", email: "haneul@acme-corp.example", phone: "010-1234-5678" }] });
    const dir = await mkdtemp(join(tmpdir(), "abcrm-rec-"));
    await writeFile(join(dir, "2026-12-13 1430 Acme 미팅.txt"), "Acme 김하늘 팀장과 미팅. 계약서 초안을 보내드리겠습니다.");
    await writeFile(join(dir, "통화 녹음 01012345678_261212_100000.m4a"), Buffer.from("fake-audio"));
    await writeFile(join(dir, "memo.pdf"), "ignored");

    // STT 없이: 텍스트만 처리, 음성은 대기
    const first = await scanRecordings(dir, app.pipeline);
    expect(first.map((r) => [r.file.slice(0, 6), r.status])).toEqual([["2026-1", "created"], ["통화 녹음 ", "needs_transcriber"]]);

    const stt = { name: "fake", transcribe: async () => "김하늘입니다. 할인 검토 결과를 금요일까지 회신드리겠습니다." };
    const second = await scanRecordings(dir, app.pipeline, stt);
    expect(second.map((r) => r.status)).toEqual(["duplicate", "created"]);

    // 전화번호로 기존 고객에 연결됨
    const contact = await app.store.findContactByEmail("haneul@acme-corp.example");
    const tl = await app.store.timeline({ contactId: contact!.id });
    expect(tl.map((a) => a.type)).toContain("call");
    expect((await app.store.listTasks()).map((t) => t.title).join()).toContain("회신드리겠습니다");

    await rename(join(dir, "2026-12-13 1430 Acme 미팅.txt"), join(dir, "renamed.txt"));
    expect((await scanRecordings(dir, app.pipeline, stt)).every((r) => r.status === "duplicate")).toBe(true);
  });

  it("폴더 수집은 sync_status에 연결로 보이고 Google 동기화와 섞이지 않는다", async () => {
    const app = await memoryApp(); close = app.close;
    const dir = await mkdtemp(join(tmpdir(), "abcrm-rec-"));
    await writeFile(join(dir, "a.txt"), "Acme와 통화. 자료 보내드리겠습니다.");
    const files = await syncRecordings(app.store, app.pipeline, dir, undefined);
    expect(files?.[0].status).toBe("created");
    expect(await syncAll(app.store, app.pipeline, () => { throw new Error("should not be called"); })).toEqual([]);
    expect((await app.store.connections())[0]).toMatchObject({ channel: "recording", account: dir, status: "active", last_error: null });
  });
});

describe("OpenAI 호환 STT", () => {
  it("multipart로 파일·모델·언어를 보내고 text를 돌려준다", async () => {
    let seen: { url: string; auth?: string; form?: FormData } = { url: "" };
    const t = new OpenAICompatibleTranscriber({
      baseUrl: "http://localhost:8000/v1/", apiKey: "k", model: "whisper-1", language: "ko",
      fetchImpl: (async (url: string, init: RequestInit) => {
        seen = { url, auth: (init.headers as Record<string, string>).Authorization, form: init.body as FormData };
        return new Response(JSON.stringify({ text: "안녕하세요" }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    expect(await t.transcribe({ data: Buffer.from("x"), filename: "a.m4a" })).toBe("안녕하세요");
    expect(seen.url).toBe("http://localhost:8000/v1/audio/transcriptions");
    expect(seen.auth).toBe("Bearer k");
    expect(seen.form?.get("model")).toBe("whisper-1");
    expect(seen.form?.get("language")).toBe("ko");
    expect((seen.form?.get("file") as File).name).toBe("a.m4a");
  });
  it("25MB를 넘으면 보내지 않는다", async () => {
    const t = new OpenAICompatibleTranscriber({ baseUrl: "x", model: "m", fetchImpl: (() => { throw new Error("no"); }) as unknown as typeof fetch });
    await expect(t.transcribe({ data: Buffer.alloc(26 * 1024 * 1024), filename: "big.mp3" })).rejects.toThrow(/25MB/);
  });
});
