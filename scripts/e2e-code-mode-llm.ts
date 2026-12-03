import "./_env.ts";
/** Read the user's configured model, then exercise both assistant modes only in an isolated database. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import postgres from "postgres";
import { eq } from "drizzle-orm";
import { db, sql } from "../src/db/index.ts";
import { member, role, roleAssignment } from "../src/db/schema.ts";
import { decryptSecretWithKey } from "../src/server/services/crypto.service.ts";
import { putSettings } from "../src/server/services/setting.service.ts";
import { loadActor } from "../src/server/auth/actor-loader.ts";
import { createProject } from "../src/server/services/project.service.ts";
import { createWorkItem } from "../src/server/services/work-item.service.ts";
import { chatRag } from "../src/server/services/rag.service.ts";

if (!process.env.FERONAVI_TEST_DIRECTORY || !process.argv[2]) throw new Error("需使用隔离runner并指定只读来源实例的runtime-env.json");
const sourceEnv = JSON.parse(await readFile(resolve(process.argv[2]), "utf8"));
assert.notEqual(sourceEnv.DATABASE_URL, process.env.DATABASE_URL);
assert.ok(["system", "cloudflare"].includes(sourceEnv.OUTBOUND_DNS_MODE ?? "system"));
process.env.OUTBOUND_DNS_MODE = sourceEnv.OUTBOUND_DNS_MODE ?? "system";
const source = postgres(sourceEnv.DATABASE_URL, { max: 1, onnotice: () => {} });
const checks = [];
const providerErrors: { status: number; message: string }[] = [];
const providerStreams: { bytes: number; contentBytes: number; argumentBytes: number; reasoningBytes: number; frames: number; keys: string[] }[] = [];
const originalFetch = globalThis.fetch;
let diagnosticKey = "";
try {
  const rows = await source`select key,value from setting where key in ('ai.chatBaseUrl','ai.chatModel','ai.chatApiKey')`;
  const settings = Object.fromEntries(rows.map(row => [row.key, row.value]));
  assert.ok(settings["ai.chatBaseUrl"] && settings["ai.chatModel"] && settings["ai.chatApiKey"], "来源实例需已配置对话模型");
  const key = await readFile(join(sourceEnv.DATA_DIR, "master.key"));
  try { settings["ai.chatApiKey"] = decryptSecretWithKey(settings["ai.chatApiKey"], key); }
  finally { key.fill(0); }
  diagnosticKey = settings["ai.chatApiKey"];
  await putSettings(settings);
  settings["ai.chatApiKey"] = undefined;
  globalThis.fetch = async (input, init) => {
    const response = await originalFetch(input, init);
    if (!response.ok && String(input).includes("/chat/completions")) {
      const clone = response.clone();
      const reader = clone.body?.getReader();
      let raw = "";
      try {
        while (reader && raw.length < 4096) { const part = await reader.read(); if (part.done) break; raw += new TextDecoder().decode(part.value); }
        let parsed: { message?: string; error?: { message?: string } } = {};
        try { parsed = JSON.parse(raw); } catch { /* Unknown upstream body stays private. */ }
        const message = String(parsed.message ?? parsed.error?.message ?? "无可用供应商错误信息").split(diagnosticKey).join("[redacted]")
          .replace(/(?:Bearer\s+|sk-|fero_)[A-Za-z0-9_.-]+/gu, "[redacted]").slice(0,500);
        providerErrors.push({ status: response.status, message });
      } finally { void reader?.cancel().catch(() => {}); }
    }
    if (response.ok && String(input).includes("/chat/completions") && response.body) {
      const stats = { bytes: 0, contentBytes: 0, argumentBytes: 0, reasoningBytes: 0, frames: 0, keys: [] as string[] };
      providerStreams.push(stats);
      let buffer = "";
      const decoder = new TextDecoder();
      const transformed = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          stats.bytes += chunk.length;
          buffer += decoder.decode(chunk, { stream: true });
          let boundary;
          while ((boundary = buffer.indexOf("\n\n")) >= 0) {
            const frame = buffer.slice(0, boundary);
            buffer = buffer.slice(boundary + 2);
            const data = frame.split("\n").filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n");
            try {
              const parsed = JSON.parse(data);
              const delta = parsed.choices?.[0]?.delta ?? {};
              stats.frames++;
              stats.keys = [...new Set([...stats.keys, ...Object.keys(delta)])];
              stats.contentBytes += Buffer.byteLength(delta.content ?? "");
              stats.reasoningBytes += Buffer.byteLength(delta.reasoning_content ?? "");
              for (const call of delta.tool_calls ?? []) stats.argumentBytes += Buffer.byteLength(call.function?.arguments ?? "");
            } catch { /* Only aggregate valid event sizes, never retain content. */ }
          }
          if (buffer.length > 500000) buffer = "";
          controller.enqueue(chunk);
        },
      }));
      return new Response(transformed, { status: response.status, headers: response.headers });
    }
    return response;
  };
  const [person] = await db.insert(member).values({ username: `code-llm-${randomUUID()}`, email: `${randomUUID()}@test.invalid`, name: "模型隔离验收", passwordHash: "unused", status: "ACTIVE" }).returning();
  const [admin] = await db.select().from(role).where(eq(role.key, "ADMIN"));
  await db.insert(roleAssignment).values({ memberId: person!.id, roleId: admin!.id, scopeType: "ORG", scopeId: null });
  const actor = (await loadActor(person!.id))!;
  const project = await createProject(actor, { key: `L${randomUUID().replaceAll("-", "").slice(0,8).toUpperCase()}`, name: "Code Mode模型基准项目" });
  for (let index = 1; index <= 3; index++) await createWorkItem(actor, project.id, { type: "TASK", title: `基准任务${index}` });
  for (const toolMode of ["tools", "code"] as const) {
    if (process.env.FERONAVI_LLM_SMOKE_MODE && process.env.FERONAVI_LLM_SMOKE_MODE !== toolMode) continue;
    const began = Date.now();
    const result = await chatRag(actor, { question: "查询当前项目的工作项总数，必须调用实时工具，以total为准。最后一行输出JSON对象，格式为{\"total\":数字}。", projectIds: [project.id] }, [project.id], undefined, { toolMode, persistent: false });
    const answer = result.answer ?? "";
    const correct = result.ok && /"total"\s*:\s*3\b/u.test(answer);
    const requests = toolMode === "code" ? await sql`select status,reply,error from code_request where member_id = ${person!.id}` : [];
    checks.push({ toolMode, correct, ok: result.ok, answer, requests, elapsedMs: Date.now() - began, usage: result.usage ?? null, model: settings["ai.chatModel"] });
    assert.ok(correct, `${toolMode}真实模型回答需与隔离数据库3项一致`);
    assert.ok(result.usage?.attempts.length, "实际模型调用必须记录usage尝试");
    console.log(`PASS ${toolMode}真实模型只读查询与隔离数据库一致，usage已记录`);
  }
} finally {
  globalThis.fetch = originalFetch;
  diagnosticKey = "";
  const output = resolve(".cache/code-mode-20261127/llm-smoke");
  await mkdir(output, { recursive: true });
  await writeFile(join(output, "report.json"), JSON.stringify({ checks, providerErrors, providerStreams, pairedBenchmarkComplete: false }, null, 2));
  await source.end();
  await sql.end();
}
