import { extname } from "node:path";
import type { Transcriber } from "./recordings.js";

const MIME: Record<string, string> = {
  ".m4a": "audio/mp4", ".mp4": "audio/mp4", ".mp3": "audio/mpeg", ".wav": "audio/wav", ".ogg": "audio/ogg",
  ".webm": "audio/webm", ".aac": "audio/aac", ".amr": "audio/amr", ".3gp": "audio/3gpp",
};
/** OpenAI 음성 인식 API의 파일 크기 상한 */
export const MAX_AUDIO_BYTES = 25 * 1024 * 1024;

/**
 * OpenAI 호환 `/audio/transcriptions` 엔드포인트용 변환기.
 * OpenAI 외에 같은 형식을 쓰는 로컬 Whisper 서버(faster-whisper-server, whisper.cpp server 등)도
 * ABCRM_STT_BASE_URL만 바꿔서 쓸 수 있다.
 */
export class OpenAICompatibleTranscriber implements Transcriber {
  readonly name: string;
  constructor(
    private opts: { baseUrl: string; apiKey?: string; model: string; language?: string; fetchImpl?: typeof fetch },
  ) {
    this.name = `stt:${opts.model}`;
  }

  async transcribe(file: { data: Buffer; filename: string }): Promise<string> {
    if (file.data.length > MAX_AUDIO_BYTES) {
      throw new Error(`파일이 25MB를 넘습니다 (${Math.round(file.data.length / 1048576)}MB). 나눠서 넣어 주세요.`);
    }
    const form = new FormData();
    const type = MIME[extname(file.filename).toLowerCase()] ?? "application/octet-stream";
    form.append("file", new Blob([new Uint8Array(file.data)], { type }), file.filename);
    form.append("model", this.opts.model);
    form.append("response_format", "json");
    if (this.opts.language) form.append("language", this.opts.language);

    const res = await (this.opts.fetchImpl ?? fetch)(`${this.opts.baseUrl.replace(/\/$/, "")}/audio/transcriptions`, {
      method: "POST",
      headers: this.opts.apiKey ? { Authorization: `Bearer ${this.opts.apiKey}` } : {},
      body: form,
    });
    if (!res.ok) throw new Error(`STT ${res.status}: ${(await res.text()).slice(0, 300)}`);
    const body = (await res.json()) as { text?: string };
    return body.text ?? "";
  }
}

/** 환경변수로 설정된 STT. 설정이 없으면 undefined (텍스트 녹취만 처리) */
export function transcriberFromEnv(): Transcriber | undefined {
  const baseUrl = process.env.ABCRM_STT_BASE_URL ?? (process.env.OPENAI_API_KEY ? "https://api.openai.com/v1" : undefined);
  if (!baseUrl) return undefined;
  return new OpenAICompatibleTranscriber({
    baseUrl,
    apiKey: process.env.ABCRM_STT_API_KEY ?? process.env.OPENAI_API_KEY,
    model: process.env.ABCRM_STT_MODEL ?? "gpt-4o-transcribe",
    language: process.env.ABCRM_STT_LANGUAGE ?? "ko",
  });
}
