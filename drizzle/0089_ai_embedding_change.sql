CREATE TABLE ai_embedding_change(
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),actor_id uuid NOT NULL,
 status text NOT NULL DEFAULT 'PREVIEW',token_hash text NOT NULL,base_hash text NOT NULL,
 candidate_encrypted text NOT NULL,target_model text NOT NULL,
 source_model text,source_revision text,target_revision text NOT NULL,
 total integer NOT NULL DEFAULT 0,processed integer NOT NULL DEFAULT 0,generation integer,
 job_id uuid,error_code text,expires_at timestamptz NOT NULL,
 created_at timestamptz NOT NULL DEFAULT now(),updated_at timestamptz NOT NULL DEFAULT now(),finished_at timestamptz,
 CONSTRAINT ai_embedding_change_status CHECK(status IN ('PREVIEW','PENDING','RUNNING','SUCCEEDED','FAILED','CANCELLED'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX ai_embedding_change_active ON ai_embedding_change((true)) WHERE status IN ('PENDING','RUNNING');
--> statement-breakpoint
CREATE INDEX ai_embedding_change_created ON ai_embedding_change(created_at DESC);
