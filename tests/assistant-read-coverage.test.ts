// @vitest-environment node
import { expect, it } from "vitest";
import { AssistantReadCoverage } from "../src/server/services/assistant-read-coverage.ts";

const project = "11111111-1111-4111-8111-111111111111";
const first = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const second = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

it("只追踪当前原问题的有界UUID，项目范围去除且大小写去重", () => {
  const coverage = new AssistantReadCoverage(`读取${first.toUpperCase()}及${second}，再次${first}，项目${project}`, [project]);
  expect(coverage.state()).toEqual({ basis: "successful_read_identifier_parameters", usedIds: [], unusedIds: [first, second], omittedCount: 0 });
});
it("原始成功读取的标识参数才计入覆盖，汇总结果中的ID不能冒充读取", () => {
  const coverage = new AssistantReadCoverage(`读取${first}与${second}`, []);
  coverage.observe({ projectId: project, planId: first });
  expect(coverage.state()).toMatchObject({ usedIds: [first], unusedIds: [second] });
  coverage.observe({ projectId: project, runId: second.toUpperCase() });
  expect(coverage.state()).toMatchObject({ usedIds: [first, second], unusedIds: [] });
  expect(coverage.correction()).toBeUndefined();
});
it("搜索正文、数组、嵌套参数与项目参数不算资源标识读取", () => {
  const coverage = new AssistantReadCoverage(`核对${first}、${second}`, []);
  coverage.observe({ q: first, ids: [second], filter: { runId: second }, projectId: first, unrelated: first });
  expect(coverage.state()).toMatchObject({ usedIds: [], unusedIds: [first, second] });
});
it("反馈精确标明参数覆盖局限，不把所有引用强制变成必读资源", () => {
  const coverage = new AssistantReadCoverage(`核对${first}、${second}`, []);
  coverage.observe({ id: first });
  const correction = coverage.correction()!;
  expect(correction).toContain(second);
  expect(correction).not.toContain(first);
  expect(correction).toMatch(/写计划参数/u);
  expect(correction).toMatch(/不表示.*必须读取/u);
  expect(correction).toMatch(/原有.*预算/u);
});
it("无引用不增加模型上下文，带ASCII前后缀的伪UUID不提取", () => {
  const coverage = new AssistantReadCoverage(`普通问题 x${first} ${second}x`, []);
  expect(coverage.state()).toBeUndefined();
  expect(coverage.correction()).toBeUndefined();
});
it("最多保留32个原问题引用，遗漏数不能冒充全部覆盖", () => {
  const ids = Array.from({ length: 35 }, (_, index) => `aaaaaaaa-aaaa-4aaa-8aaa-${index.toString(16).padStart(12, "0")}`);
  const coverage = new AssistantReadCoverage(ids.join("，"), []);
  expect(coverage.state()?.unusedIds).toHaveLength(32);
  expect(coverage.state()?.omittedCount).toBe(3);
  for (const id of ids) coverage.observe({ resourceId: id });
  expect(coverage.state()).toMatchObject({ usedIds: ids.slice(0, 32), unusedIds: [], omittedCount: 3 });
});
it("多次读取的覆盖集合稳定，调用方不能修改内部状态", () => {
  const coverage = new AssistantReadCoverage(`读取${first}`, []);
  coverage.observe({ caseId: first });
  coverage.observe({ caseId: first });
  coverage.state()!.usedIds.length = 0;
  expect(coverage.state()).toMatchObject({ usedIds: [first], unusedIds: [] });
});
