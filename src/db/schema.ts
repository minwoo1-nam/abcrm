// ABCrm 스키마. 모든 레코드는 workspace에 속한다 (1인 → 팀 → 대기업 확장의 경계).
// 사람이 직접 채우는 필드는 없고, 대부분 Activity에서 자동으로 만들어진다.
export const SCHEMA_SQL = /* sql */ `
CREATE TABLE IF NOT EXISTS workspaces (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS companies (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  TEXT NOT NULL REFERENCES workspaces(id),
  name          TEXT NOT NULL,
  domain        TEXT,
  industry      TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, domain)
);

CREATE TABLE IF NOT EXISTS contacts (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  TEXT NOT NULL REFERENCES workspaces(id),
  company_id    UUID REFERENCES companies(id),
  name          TEXT,
  email         TEXT,
  phone         TEXT,
  title         TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, email)
);

CREATE TABLE IF NOT EXISTS deals (
  id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id      TEXT NOT NULL REFERENCES workspaces(id),
  company_id        UUID REFERENCES companies(id),
  name              TEXT NOT NULL,
  stage             TEXT NOT NULL DEFAULT 'lead',
  amount            NUMERIC,
  currency          TEXT DEFAULT 'KRW',
  close_date        DATE,
  confidence        REAL,
  last_activity_at  TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS activities (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id  TEXT NOT NULL REFERENCES workspaces(id),
  type          TEXT NOT NULL,          -- email | meeting | call | note
  source        TEXT NOT NULL,          -- gmail | gcal | recording | mcp | seed
  external_id   TEXT NOT NULL,
  occurred_at   TIMESTAMPTZ NOT NULL,
  subject       TEXT,
  summary       TEXT NOT NULL,
  sentiment     TEXT,
  raw_text      TEXT,
  company_id    UUID REFERENCES companies(id),
  deal_id       UUID REFERENCES deals(id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (workspace_id, source, external_id)
);
CREATE INDEX IF NOT EXISTS activities_company_idx ON activities (company_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS activities_deal_idx ON activities (deal_id, occurred_at DESC);

CREATE TABLE IF NOT EXISTS activity_participants (
  activity_id  UUID NOT NULL REFERENCES activities(id) ON DELETE CASCADE,
  contact_id   UUID NOT NULL REFERENCES contacts(id),
  PRIMARY KEY (activity_id, contact_id)
);

CREATE TABLE IF NOT EXISTS tasks (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id        TEXT NOT NULL REFERENCES workspaces(id),
  title               TEXT NOT NULL,
  due_date            DATE,
  status              TEXT NOT NULL DEFAULT 'open',   -- open | done
  contact_id          UUID REFERENCES contacts(id),
  company_id          UUID REFERENCES companies(id),
  deal_id             UUID REFERENCES deals(id),
  source_activity_id  UUID REFERENCES activities(id),
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at        TIMESTAMPTZ
);

-- AI가 딜을 바꾸고 싶을 때는 바로 바꾸지 않고 제안으로 남긴다 (사용자 승인 후 반영).
CREATE TABLE IF NOT EXISTS deal_suggestions (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id        TEXT NOT NULL REFERENCES workspaces(id),
  deal_id             UUID NOT NULL REFERENCES deals(id),
  field               TEXT NOT NULL,     -- stage | amount | close_date
  value               TEXT NOT NULL,
  reason              TEXT,
  source_activity_id  UUID REFERENCES activities(id),
  status              TEXT NOT NULL DEFAULT 'pending',  -- pending | applied | dismissed
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS connections (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id    TEXT NOT NULL REFERENCES workspaces(id),
  channel         TEXT NOT NULL,     -- gmail | gcal | recording
  account         TEXT,
  sync_cursor     TEXT,
  last_synced_at  TIMESTAMPTZ,
  status          TEXT NOT NULL DEFAULT 'active',
  last_error      TEXT,
  UNIQUE (workspace_id, channel, account)
);
-- OAuth 토큰 등 (ABCRM_SECRET_KEY가 있으면 AES-256-GCM 암호화)
ALTER TABLE connections ADD COLUMN IF NOT EXISTS secret TEXT;
-- 메일 방향 (inbound: 고객 → 우리, outbound: 우리 → 고객)
ALTER TABLE activities ADD COLUMN IF NOT EXISTS direction TEXT;
-- 할 일 종류 (promise: 대화에서 뽑은 약속, reply: 답장 대기, stale_deal: 정체 딜)
ALTER TABLE tasks ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'promise';
`;
