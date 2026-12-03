ALTER TABLE rag_conversation ADD COLUMN tool_mode text NOT NULL DEFAULT 'tools' CHECK(tool_mode IN ('tools','code'));
--> statement-breakpoint
CREATE TABLE code_control (
  id text PRIMARY KEY, generation uuid NOT NULL DEFAULT gen_random_uuid(), updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
INSERT INTO code_control(id) VALUES ('current');
--> statement-breakpoint
CREATE TABLE code_subject (
  member_id uuid PRIMARY KEY REFERENCES member(id) ON DELETE CASCADE,
  window_at timestamptz NOT NULL DEFAULT now(), controls integer NOT NULL DEFAULT 0
);
--> statement-breakpoint
CREATE TABLE code_request (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), member_id uuid NOT NULL REFERENCES member(id) ON DELETE CASCADE,
  origin text NOT NULL, credential_scope text NOT NULL, request_key text NOT NULL, request_hash text NOT NULL,
  kind text NOT NULL CHECK(kind IN ('execute','commit')), generation uuid NOT NULL, project_ids jsonb NOT NULL,
  status text NOT NULL DEFAULT 'running' CHECK(status IN ('running','completed','failed','cancelled','unknown')),
  cancel_requested boolean NOT NULL DEFAULT false, reply jsonb, error jsonb,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), ended_at timestamptz,
  UNIQUE(member_id,origin,credential_scope,request_key)
);
--> statement-breakpoint
CREATE TABLE code_lease (
  request_id uuid PRIMARY KEY REFERENCES code_request(id) ON DELETE CASCADE,
  member_id uuid NOT NULL REFERENCES member(id) ON DELETE CASCADE, generation uuid NOT NULL, expires_at timestamptz NOT NULL
);
--> statement-breakpoint
CREATE INDEX code_lease_subject_idx ON code_lease(member_id,expires_at);
--> statement-breakpoint
CREATE TABLE code_cancel (
  member_id uuid NOT NULL REFERENCES member(id) ON DELETE CASCADE, origin text NOT NULL,
  credential_scope text NOT NULL, request_key text NOT NULL, expires_at timestamptz NOT NULL,
  PRIMARY KEY(member_id,origin,credential_scope,request_key)
);
--> statement-breakpoint
CREATE TABLE code_plan (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(), request_id uuid NOT NULL REFERENCES code_request(id) ON DELETE CASCADE,
  generation uuid NOT NULL, document jsonb NOT NULL, hash text NOT NULL, version integer NOT NULL DEFAULT 1,
  status text NOT NULL DEFAULT 'prepared' CHECK(status IN ('prepared','committing','succeeded','partially_succeeded','blocked','failed','unknown','cancelled','expired','superseded')),
  execution_request_id uuid REFERENCES code_request(id), expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE TABLE code_step (
  id uuid PRIMARY KEY, plan_id uuid NOT NULL REFERENCES code_plan(id) ON DELETE CASCADE,
  ordinal integer NOT NULL, tool_name text NOT NULL, status text NOT NULL DEFAULT 'pending', verification text NOT NULL DEFAULT 'unverified',
  result jsonb, error jsonb, started_at timestamptz, ended_at timestamptz, UNIQUE(plan_id,ordinal)
);
