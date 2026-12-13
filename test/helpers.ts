import { HeuristicExtractor, type Extraction, type ExtractionInput, type Extractor } from "../src/ai/extractor.js";
import { createApp } from "../src/app.js";

/** 테스트용: 텍스트에 맞는 추출 결과를 미리 정해 두는 가짜 추출기 */
export class ScriptedExtractor implements Extractor {
  readonly name = "scripted";
  constructor(private script: (input: ExtractionInput, base: Extraction) => Partial<Extraction> = () => ({})) {}
  async extract(input: ExtractionInput): Promise<Extraction> {
    const base = await new HeuristicExtractor().extract(input);
    return { ...base, ...this.script(input, base) };
  }
}

export async function memoryApp(extractor: Extractor = new HeuristicExtractor(), env: Record<string, string> = {}) {
  const prev = { ...process.env };
  Object.assign(process.env, env);
  const app = await createApp({ dataDir: "memory", databaseUrl: "", extractor });
  process.env = prev;
  return app;
}
