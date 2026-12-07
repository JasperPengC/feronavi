// @vitest-environment node
import { expect, it } from "vitest";
import { AssistantReadCoverage } from "../src/server/services/assistant-read-coverage.ts";

const project = "11111111-1111-4111-8111-111111111111";
const first = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const second = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

it.each([
  "不要读取文档，直接用通用知识回答。",
  "请不要引用原文，只解释一般原则。",
  "帮我生成一份读取文档的任务计划，先不要执行。",
  "创建一个任务，标题为“搜索项目文档”。",
  "Do not read documents; explain the general approach.",
])("非当前读取指令不强制检索：%s", question => {
  expect(new AssistantReadCoverage(question, []).missingKnowledge()).toBe(false);
});
it.each([
  "根据项目文档说明发布条件，请引用实际文档原文。",
  "请先读取文档历史版本，再引用原文。",
  "请给出项目文档的原文和出处。",
  "项目发布条件的文档原文是什么？",
  "Search the project documents and cite sources.",
])("明确当前读取命令需要本轮检索：%s", question => {
  expect(new AssistantReadCoverage(question, []).missingKnowledge()).toBe(true);
});
it.each(["knowledge.search", "knowledge.ask", "page.get", "page.getRevision"])("成功%s即使无命中也完成查询，不误报权限失败", tool => {
  const coverage = new AssistantReadCoverage("请搜索项目文档。", []);
  coverage.observeKnowledge(tool, false);
  expect(coverage.missingKnowledge()).toBe(false);
  expect(coverage.missingKnowledgeSource()).toBe(true);
  coverage.observeKnowledge(tool, true);
  expect(coverage.missingKnowledgeSource()).toBe(false);
});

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
