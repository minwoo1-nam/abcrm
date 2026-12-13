import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import { z } from "zod";

export const DEAL_STAGES = ["lead", "qualified", "proposal", "negotiation", "won", "lost"] as const;
export type DealStage = (typeof DEAL_STAGES)[number];

/** AI 정리 결과. 활동 하나에서 CRM에 남길 모든 것을 뽑는다. */
export const ExtractionSchema = z.object({
  is_sales_relevant: z
    .boolean()
    .describe("고객·잠재고객과의 영업/업무 활동이면 true. 뉴스레터, 광고, 시스템 알림, 사내 잡담이면 false"),
  summary: z.string().describe("한국어 2~3문장 요약. 누가, 무엇을, 어떤 결론으로"),
  sentiment: z.enum(["positive", "neutral", "negative"]),
  people: z
    .array(
      z.object({
        name: z.string().nullable(),
        email: z.string().nullable(),
        phone: z.string().nullable(),
        title: z.string().nullable().describe("직함 (예: 구매팀장)"),
        company: z.string().nullable(),
      }),
    )
    .describe("우리 쪽이 아닌 상대방(고객) 사람들"),
  company_name: z.string().nullable().describe("상대 회사 이름"),
  deal_signal: z
    .object({
      deal_name: z.string().nullable(),
      stage: z.enum(DEAL_STAGES).nullable(),
      amount: z.number().nullable().describe("언급된 거래 금액 (원 단위 숫자)"),
      close_date: z.string().nullable().describe("YYYY-MM-DD"),
      reason: z.string().describe("이렇게 판단한 근거가 된 문장"),
    })
    .nullable()
    .describe("거래(딜)와 관련된 신호. 없으면 null"),
  tasks: z
    .array(z.object({ title: z.string(), due_date: z.string().nullable().describe("YYYY-MM-DD") }))
    .describe("우리 쪽이 해야 할 후속 조치 (약속, 요청받은 것)"),
});
export type Extraction = z.infer<typeof ExtractionSchema>;

export interface ExtractionInput {
  type: "email" | "meeting" | "call" | "note";
  occurredAt: string;
  subject?: string;
  text: string;
  participants: { name?: string; email?: string; phone?: string }[];
  ownerName?: string;
}

export interface Extractor {
  readonly name: string;
  extract(input: ExtractionInput): Promise<Extraction>;
}

const SYSTEM_PROMPT = `너는 영업 CRM의 자동 기록 담당이다. 영업 담당자는 아무것도 입력하지 않으므로,
이메일·미팅·통화 기록 하나를 받아 CRM에 남길 정보를 정확히 뽑아야 한다.
- 원문에 없는 사실은 만들지 않는다. 모르면 null.
- 날짜는 활동 시각을 기준으로 상대 표현("다음 주 화요일")을 YYYY-MM-DD로 바꾼다.
- tasks에는 우리 쪽(영업 담당자)이 해야 할 일만 넣는다.
- deal_signal.stage는 대화에 근거가 분명할 때만 채운다.`;

/** Claude API로 구조화 추출. ANTHROPIC_API_KEY 또는 `ant auth login` 자격 증명이 필요하다. */
export class ClaudeExtractor implements Extractor {
  readonly name = "claude";
  private client: Anthropic;
  constructor(
    client?: Anthropic,
    private model = process.env.ABCRM_MODEL ?? "claude-opus-5-5",
  ) {
    this.client = client ?? new Anthropic();
  }

  async extract(input: ExtractionInput): Promise<Extraction> {
    const participants = input.participants
      .map((p) => [p.name, p.email, p.phone].filter(Boolean).join(" / "))
      .join("\n");
    const content = [
      `유형: ${input.type}`,
      `시각: ${input.occurredAt}`,
      input.ownerName ? `영업 담당자(우리 쪽): ${input.ownerName}` : "",
      input.subject ? `제목: ${input.subject}` : "",
      `참여자:\n${participants || "(정보 없음)"}`,
      `---\n${input.text}`,
    ]
      .filter(Boolean)
      .join("\n");

    const response = await this.client.messages.parse({
      model: this.model,
      max_tokens: 16000,
      output_config: { effort: "low", format: zodOutputFormat(ExtractionSchema) },
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content }],
    });
    if (response.stop_reason === "refusal" || !response.parsed_output) {
      // 추출 실패 시에도 기록은 남긴다: 규칙 기반으로 대체
      return new HeuristicExtractor().extract(input);
    }
    return response.parsed_output;
  }
}

const TASK_PATTERNS = [
  /[^.\n!?]*(보내드리겠|보내드릴게|드리겠습니다|드릴게요|연락드리|공유드리|회신드리|준비하겠|검토하겠)[^.\n!?]*/g,
  /[^.\n!?]*\b(I will|I'll|will send|follow up|get back to you)\b[^.\n!?]*/gi,
];
const EMAIL_RE = /[\w.+-]+@[\w-]+(\.[\w-]+)+/g;

/** API 키 없이도 돌아가는 규칙 기반 추출기 (오프라인 개발·테스트·장애 대비). */
export class HeuristicExtractor implements Extractor {
  readonly name = "heuristic";
  async extract(input: ExtractionInput): Promise<Extraction> {
    const text = input.text.trim();
    const firstLines = text.replace(/\s+/g, " ").slice(0, 200);
    const summary = input.subject ? `${input.subject}: ${firstLines}` : firstLines;

    const tasks: Extraction["tasks"] = [];
    for (const re of TASK_PATTERNS) {
      for (const m of text.matchAll(re)) {
        const title = m[0].trim();
        if (title && !tasks.some((t) => t.title === title)) tasks.push({ title, due_date: null });
      }
    }

    const people: Extraction["people"] = input.participants.map((p) => ({
      name: p.name ?? null,
      email: p.email?.toLowerCase() ?? null,
      phone: p.phone ?? null,
      title: null,
      company: null,
    }));
    for (const email of text.match(EMAIL_RE) ?? []) {
      if (!people.some((p) => p.email === email.toLowerCase())) {
        people.push({ name: null, email: email.toLowerCase(), phone: null, title: null, company: null });
      }
    }

    const lowered = text.toLowerCase();
    const notSales = /unsubscribe|수신거부|newsletter|뉴스레터|광고\)/.test(lowered);
    return {
      is_sales_relevant: !notSales,
      summary,
      sentiment: "neutral",
      people,
      company_name: null,
      deal_signal: null,
      tasks,
    };
  }
}

/** 자격 증명이 있으면 Claude, 없으면 규칙 기반. ABCRM_EXTRACTOR=heuristic 으로 강제 가능. */
export function defaultExtractor(): Extractor {
  const forced = process.env.ABCRM_EXTRACTOR;
  if (forced === "heuristic") return new HeuristicExtractor();
  if (forced === "claude" || process.env.ANTHROPIC_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN) {
    return new ClaudeExtractor();
  }
  return new HeuristicExtractor();
}
