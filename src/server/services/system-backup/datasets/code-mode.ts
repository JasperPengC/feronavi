import { defineDataset } from "../types.ts";
/** Execution facts migrate; leases and deployment authority are never restored. */
export const codeModeDatasets = [
  defineDataset({ name: "execution.code_request", tableName: "code_request", minimumMode: "safe",
    columns: ["id", "member_id", "origin", "credential_scope", "request_key", "request_hash", "kind", "generation", "project_ids", "access_policy", "status", "cancel_requested", "reply", "error", "created_at", "updated_at", "ended_at"],
    dateColumns: ["created_at", "updated_at", "ended_at"], orderBy: ["id"], dependsOn: ["identity.member"],
  }),
  defineDataset({ name: "execution.code_plan", tableName: "code_plan", minimumMode: "safe",
    columns: ["id", "request_id", "generation", "document", "hash", "version", "status", "execution_request_id", "expires_at", "created_at", "updated_at"],
    dateColumns: ["expires_at", "created_at", "updated_at"], orderBy: ["id"], dependsOn: ["execution.code_request"],
  }),
  defineDataset({ name: "execution.code_step", tableName: "code_step", minimumMode: "safe",
    columns: ["id", "plan_id", "ordinal", "tool_name", "status", "verification", "result", "error", "started_at", "ended_at"],
    dateColumns: ["started_at", "ended_at"], orderBy: ["plan_id", "ordinal"], dependsOn: ["execution.code_plan"],
  }),
];
