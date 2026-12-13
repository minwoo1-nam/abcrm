import type { CrmStore } from "./crm/store.js";
import type { IngestPipeline, RawActivity } from "./pipeline/ingest.js";

const daysAgo = (n: number) => new Date(Date.now() - n * 864e5).toISOString();

/** 가상의 샘플 데이터. 실제 회사·인물과 무관하다. */
export const SAMPLE_ACTIVITIES: RawActivity[] = [
  {
    source: "seed", externalId: "mail-1", type: "email", occurredAt: daysAgo(20),
    subject: "물류 자동화 솔루션 도입 문의",
    participants: [{ name: "김하늘", email: "haneul.kim@hanbit-logis.example" }], companyHint: "한빛물류",
    text: "안녕하세요, 한빛물류 구매팀 김하늘입니다. 창고 재고 관리 자동화 솔루션 도입을 검토 중이라 문의드립니다. 50인 규모 기준 견적을 받아볼 수 있을까요?",
  },
  {
    source: "seed", externalId: "mtg-1", type: "meeting", occurredAt: daysAgo(14),
    subject: "한빛물류 요구사항 미팅",
    participants: [{ name: "김하늘", email: "haneul.kim@hanbit-logis.example" }, { name: "박도윤", email: "doyun.park@hanbit-logis.example" }],
    text: "한빛물류 김하늘 팀장, 박도윤 IT담당과 미팅. 바코드 스캐너 연동과 기존 ERP 연동이 필수 조건. 예산은 연 4천만원 수준. 다음 주까지 견적서와 ERP 연동 사례를 보내드리겠습니다.",
  },
  {
    source: "seed", externalId: "call-1", type: "call", occurredAt: daysAgo(3),
    participants: [{ name: "김하늘", phone: "010-1234-5678", email: "haneul.kim@hanbit-logis.example" }],
    text: "김하늘 팀장 통화. 견적서 잘 받았고 내부 검토 중. 가격이 경쟁사보다 조금 높다는 의견이 있음. 할인 가능 여부를 이번 주 금요일까지 회신드리겠습니다.",
  },
  {
    source: "seed", externalId: "mail-2", type: "email", occurredAt: daysAgo(30),
    subject: "Re: 파일럿 결과 공유",
    participants: [{ name: "이서준", email: "seojun.lee@bluepeak.example" }], companyHint: "블루피크",
    text: "이서준입니다. 파일럿 결과 내부 반응이 좋았습니다. 정식 계약 조건은 다음 분기에 다시 논의하시죠.",
  },
  {
    source: "seed", externalId: "mail-3", type: "email", occurredAt: daysAgo(1),
    subject: "[뉴스레터] 12월 업계 소식",
    participants: [{ email: "newsletter@industry-news.example" }],
    text: "이번 달 업계 소식입니다. 수신거부를 원하시면 여기를 누르세요.",
  },
];

export async function seed(store: CrmStore, pipeline: IngestPipeline) {
  const results = [];
  for (const a of SAMPLE_ACTIVITIES) results.push(await pipeline.ingest(a));
  // 규칙 기반 추출기는 딜을 만들지 않으므로 샘플 딜은 직접 만든다
  const hanbit = await store.findCompanyByDomain("hanbit-logis.example");
  if (hanbit && !(await store.openDealForCompany(hanbit.id))) {
    const d = await store.createDeal({ name: "한빛물류 재고관리 자동화", company_id: hanbit.id, stage: "proposal", amount: 40000000 });
    await store.db.query(`UPDATE activities SET deal_id=$1 WHERE company_id=$2`, [d.id, hanbit.id]);
    await store.db.query(`UPDATE tasks SET deal_id=$1 WHERE company_id=$2`, [d.id, hanbit.id]);
    await store.touchDeal(d.id, daysAgo(3));
  }
  const blue = await store.findCompanyByDomain("bluepeak.example");
  if (blue && !(await store.openDealForCompany(blue.id))) {
    const d = await store.createDeal({ name: "블루피크 정식 계약", company_id: blue.id, stage: "qualified" });
    await store.touchDeal(d.id, daysAgo(30));
  }
  return results;
}
