# ABCrm

입력하지 않아도 남는 AI Business CRM. 이메일·미팅·통화가 자동으로 기록되고, CRM 전체를 MCP 서버로 노출해 Claude 같은 MCP 클라이언트에서 대화로 사용합니다.

## 현재 상태 (MVP 1~4단계)

- 데이터 모델: 회사, 고객, 딜, 활동, 할 일, AI 딜 변경 제안, 채널 연결
- 수집 파이프라인: 중복 제거 → 비영업 걸러내기(사내·자동발송·뉴스레터) → AI 정리 → 고객·회사 매칭 → 딜 연결 → 할 일 추출
- AI 정리: Claude API 구조화 출력. 자격 증명이 없거나 실패하면 규칙 기반 추출기로 대체
- MCP 도구 13개, 프롬프트 2개 (`daily_briefing`, `weekly_pipeline_review`)
- DB: 기본은 내장 PostgreSQL(PGlite), `DATABASE_URL`을 주면 실제 PostgreSQL
- Gmail 자동 수집: 최근 30일 → 이후 history 기반 증분. 프로모션·메일링 리스트·인용문 제외
- Google Calendar 자동 수집: 외부 참석자가 있고 끝난 미팅만 기록. `meeting_brief`는 다가오는 미팅을 자동 브리핑

- 통화·미팅 녹음: 폴더에 넣으면 자동 기록. 음성은 OpenAI 호환 STT로 변환, 녹취 텍스트(.txt/.md/.vtt/.srt)는 그대로. 파일 내용 해시로 중복 방지, 삼성 통화녹음 파일 이름에서 상대방·전화번호·시각을 읽어 기존 고객에 연결
- 놓침 방지 알림(자동 할 일): 24시간 넘게 답장 안 한 고객 메일, 14일 넘게 조용한 딜. 이후 연락이 생기면 자동 완료
- MCP 서버가 5분마다(`ABCRM_SYNC_MINUTES`) 수집과 알림 규칙을 함께 실행

## 통화·미팅 녹음 연결

```bash
export ABCRM_RECORDINGS_DIR=~/Recordings/abcrm     # 휴대폰 통화녹음을 동기화하는 폴더 등
# 클라우드: OpenAI
export OPENAI_API_KEY=...
# 또는 로컬 Whisper 서버 (OpenAI 호환 /v1/audio/transcriptions)
export ABCRM_STT_BASE_URL=http://localhost:8000/v1 ABCRM_STT_MODEL=whisper-1
npm run sync
```

녹음 파일은 25MB까지 처리합니다. 폴더를 지정하면 MCP 서버가 1분(또는 `ABCRM_SYNC_MINUTES`)마다 새 파일을 확인합니다.

## Google 계정 연결 (Gmail + Calendar)

1. [Google Cloud Console](https://console.cloud.google.com/)에서 프로젝트를 만들고 Gmail API, Google Calendar API를 사용 설정
2. OAuth 동의 화면 설정 후 테스트 사용자에 본인 계정 추가
3. 사용자 인증 정보 → OAuth 클라이언트 ID → 유형 **데스크톱 앱**
4. 실행:

```bash
export GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=...
export ABCRM_SECRET_KEY=$(openssl rand -hex 32)   # 토큰 암호화 키 (보관 필수)
npm run connect:google     # 출력된 주소를 브라우저에서 열어 승인
npm run sync               # 첫 수집
npm run sync:watch         # 5분마다 계속 수집 (또는 MCP 서버에 ABCRM_SYNC_MINUTES=5)
```

권한은 읽기 전용(`gmail.readonly`, `calendar.readonly`)만 요청합니다.

## 실행

```bash
npm install
npm run seed          # 샘플 데이터 (가상의 회사·인물)
npm test
```

Claude 자격 증명 (선택, 없으면 규칙 기반 추출):

```bash
ant auth login        # 또는 export ANTHROPIC_API_KEY=...
```

### Claude Desktop에 연결 (stdio)

```bash
npm run build
```

`claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "abcrm": {
      "command": "node",
      "args": ["/절대경로/abcrm/dist/bin/stdio.js"],
      "env": {
        "ABCRM_DATA_DIR": "/절대경로/abcrm/data/pglite",
        "ABCRM_INTERNAL_DOMAINS": "mycompany.com",
        "ABCRM_OWNER_EMAILS": "me@mycompany.com",
        "ABCRM_SYNC_MINUTES": "5",
        "ABCRM_SECRET_KEY": "...",
        "GOOGLE_CLIENT_ID": "...",
        "GOOGLE_CLIENT_SECRET": "..."
      }
    }
  }
}
```

### 원격 MCP (Streamable HTTP)

```bash
ABCRM_HTTP_TOKEN=secret npm run mcp:http   # http://127.0.0.1:3333/mcp
```

## 환경변수

| 변수 | 설명 |
| --- | --- |
| `DATABASE_URL` | PostgreSQL 연결 문자열. 없으면 내장 PGlite |
| `ABCRM_DATA_DIR` | PGlite 데이터 폴더 (기본 `./data/pglite`) |
| `ABCRM_INTERNAL_DOMAINS` | 우리 회사 도메인 (쉼표 구분). 사내끼리만 오간 활동은 기록하지 않음 |
| `ABCRM_OWNER_EMAILS` | 영업 담당자 본인 이메일 |
| `ABCRM_EXTRACTOR` | `claude` 또는 `heuristic` 강제 |
| `ABCRM_MODEL` | 추출 모델 (기본 `claude-opus-5-5`) |
| `ABCRM_HTTP_TOKEN` | HTTP 서버 Bearer 토큰 |
| `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` | Google OAuth 클라이언트 (데스크톱 앱) |
| `ABCRM_SECRET_KEY` | 연결 토큰 암호화 키 |
| `ABCRM_SYNC_MINUTES` | MCP 서버와 함께 수집·알림을 돌릴 주기(분, 기본 5). 0이면 끔 |
| `ABCRM_RECORDINGS_DIR` | 통화·미팅 녹음·녹취 폴더 |
| `ABCRM_STT_BASE_URL` / `ABCRM_STT_API_KEY` | OpenAI 호환 STT 주소·키 (없으면 `OPENAI_API_KEY`로 OpenAI 사용) |
| `ABCRM_STT_MODEL` / `ABCRM_STT_LANGUAGE` | STT 모델 (기본 `gpt-4o-transcribe`), 언어 (기본 `ko`) |
| `ABCRM_TZ_OFFSET` | 녹음 파일 이름 시각의 시간대 (기본 `+09:00`) |
| `ABCRM_REPLY_HOURS` | 답장 필요 알림 기준 시간 (기본 24) |
| `ABCRM_STALE_DAYS` | 정체 딜 알림 기준 일수 (기본 14) |

## MCP 도구

| 도구 | 하는 일 |
| --- | --- |
| `search_crm` | 회사·고객·딜·활동 통합 검색 |
| `get_contact` / `get_company` | 프로필 + 최근 활동 + 열린 할 일 |
| `get_timeline` | 고객·회사·딜별 활동 타임라인 |
| `list_deals` | 파이프라인, 정체 딜, 승인 대기 AI 제안 |
| `update_deal` | 딜 변경, AI 제안 승인·기각, 새 딜 |
| `list_tasks` / `complete_task` | 자동으로 생긴 할 일 (약속·답장 필요·정체 딜) |
| `log_activity` | 대화로 활동 보완 기록 |
| `ingest_recording` | 통화·미팅 녹취 텍스트나 음성 파일 경로를 기록 |
| `meeting_brief` | 미팅 브리핑 재료 (대상 없이 부르면 다가오는 미팅 전부) |
| `draft_followup` | 후속 메일 초안 재료 (발송하지 않음) |
| `sync_status` | 채널별 수집 현황 |
