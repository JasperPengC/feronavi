CREATE TABLE ai_call_record (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(), member_id uuid,
 request_id text NOT NULL, kind text NOT NULL, source text NOT NULL, mode text,
 snapshot jsonb NOT NULL, operation text, status text NOT NULL DEFAULT 'RUNNING',
 input_tokens bigint, output_tokens bigint, cached_input_tokens bigint, total_tokens bigint,
 returned_model text, error_code text,
 started_at timestamptz NOT NULL DEFAULT now(), finished_at timestamptz,
 CONSTRAINT ai_call_kind CHECK(kind IN ('CHAT','EMBEDDING','RETRIEVAL','TOOL')),
 CONSTRAINT ai_call_source CHECK(source IN ('ASSISTANT','KNOWLEDGE','INDEX','MODEL_TEST','MCP')),
 CONSTRAINT ai_call_mode CHECK(mode IS NULL OR mode IN ('tools','code')),
 CONSTRAINT ai_call_status CHECK(status IN ('RUNNING','SUCCEEDED','FAILED','CANCELLED','INTERRUPTED')),
 CONSTRAINT ai_call_usage CHECK((input_tokens IS NULL OR input_tokens BETWEEN 0 AND 9007199254740991) AND (output_tokens IS NULL OR output_tokens BETWEEN 0 AND 9007199254740991) AND (cached_input_tokens IS NULL OR cached_input_tokens BETWEEN 0 AND 9007199254740991) AND (total_tokens IS NULL OR total_tokens BETWEEN 0 AND 9007199254740991))
);
--> statement-breakpoint
CREATE INDEX ai_call_started_idx ON ai_call_record(started_at DESC,id);
--> statement-breakpoint
CREATE INDEX ai_call_request_idx ON ai_call_record(request_id);
--> statement-breakpoint
CREATE INDEX ai_call_running_idx ON ai_call_record(started_at) WHERE status='RUNNING';
--> statement-breakpoint
CREATE TABLE ai_usage_legacy (
 id uuid PRIMARY KEY, member_id uuid, period text NOT NULL, period_start date NOT NULL,
 tokens bigint NOT NULL, calls integer NOT NULL, queries integer NOT NULL,
 captured_at timestamptz NOT NULL DEFAULT now()
);
--> statement-breakpoint
INSERT INTO ai_usage_legacy(id,member_id,period,period_start,tokens,calls,queries)
 SELECT id,member_id,period,period_start,embedding_tokens,embedding_calls,query_count FROM ai_usage_counter;
