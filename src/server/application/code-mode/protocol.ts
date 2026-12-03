import type { CodeJson, CodeSafeError } from "../../../shared/code-mode.ts";
import type { CodeReadShape } from "./read-shape.ts";
export type WorkerReply =
  | { type: "call"; id: number; operation: "call" | "propose"; name: string; args: CodeJson }
  | { type: "result"; result: CodeJson }
  | { type: "error"; error: CodeSafeError & { schemaIssueRef?: { readId: number; nodes: number[] } } };
export type HostReply = { type: "response"; id: number; value: CodeJson; shape?: CodeReadShape } | { type: "response"; id: number; error: CodeSafeError };
export interface SandboxWorkerInput { code: string; input: CodeJson; executionMs: number }
