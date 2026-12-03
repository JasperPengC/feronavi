// @vitest-environment node
import { expect, it } from "vitest";
import { assistantSystemPrompt } from "../src/server/services/assistant-prompts.ts";
it.each(["tools", "code"] as const)("%s稳定业务规则先于时钟和授权项目，动态变化不破坏整段前缀", toolMode => {
  const first = assistantSystemPrompt({ now: "2026-12-01T01:00:00Z", projects: [], toolMode });
  const next = assistantSystemPrompt({ now: "2026-12-01T02:00:00Z", projects: [{ id: "p", name: "P", key: "P" }], toolMode });
  const boundary = first.indexOf("当前时间");
  expect(boundary).toBeGreaterThan(1500);
  expect(first.slice(0, boundary)).toBe(next.slice(0, boundary));
  expect(next).toContain('"id":"p"');
});
