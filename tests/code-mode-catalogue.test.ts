// @vitest-environment node
import { expect, it } from "vitest";
import { searchCodeTools } from "../src/server/application/code-mode/catalogue.ts";
import type { ToolDef } from "../src/server/application/capabilities/tools.ts";
const read = { kind: "read" as const, inputSchema: { type: "object", properties: {} }, outputSchema: { type: "object", properties: { ok: { type: "boolean" } } }, handler: async () => ({ ok: true }) };
const tools: ToolDef[] = [
  { ...read, name: "workitem.get", description: "读取工作项当前详情" },
  { ...read, name: "workitem.list", description: "查询延期工作项" },
  { ...read, name: "page.get", description: "读取文档" },
  { ...read, name: "meta.capabilities", description: "完整目录" },
  { ...read, kind: "write", name: "workitem.create", description: "创建工作项", inputSchema: { type: "object", properties: { title: { type: "string" }, userConfirmed: { type: "boolean" }, idempotencyKey: { type: "string" } }, required: ["title", "userConfirmed"] } },
];
const access = { tools, canDiscover: async (tool: ToolDef) => tool.name !== "page.get" };
it.each([
  "code.commit 确认提交计划 执行写操作",
  "code commit 提交已准备写计划 执行",
  "commit 提交确认写计划执行 userConfirmed",
])("宿主确认入口查询不返回无关业务契约：%s", async query => {
  const scoped = { ...access, tools: [
    ...tools,
    { ...read, kind: "write" as const, name: "page.update", description: "修改文档后确认提交" },
    { ...read, kind: "write" as const, name: "plan.updateIteration", description: "修改计划并确认执行" },
  ] };
  const reply = await searchCodeTools(scoped, { query });
  expect(reply.candidates).toEqual([]);
  expect(reply.contracts).toEqual([]);
  expect(reply.schemaHint).toContain("api.propose");
  await expect(searchCodeTools(scoped, { names: ["code.commit"] })).rejects.toMatchObject({ code: "FORBIDDEN" });
});
it("业务创建与宿主确认同时出现时仍取得创建契约，不混入无关写入", async () => {
  const reply = await searchCodeTools(access, { query: "创建父子任务 workitem.create 然后 code.commit 确认提交计划" });
  expect(reply.contracts.map(tool => tool.name)).toEqual(["workitem.create"]);
  expect(reply.schemaHint).toContain("api.propose");
});
it("测试报告查询优先取得报告与执行契约，不注入仅在长描述提及测试的需求契约", async () => {
  const scoped = { ...access, tools: [
    { ...read, name: "testPlan.get", description: "读取构建、环境、固定用例版本及最新执行；开始后的范围不可修改。" },
    { ...read, name: "testPlan.report", description: "读取全部尝试与每用例最新结果。passed仅在计划完成且最新结果全部通过时为true；来源仍为SELF_REPORTED，不能冒充可信CI证据。" },
    { ...read, name: "testRun.get", description: "读取执行、固定步骤、逐步实际结果、原始/复测链及关联缺陷。" },
    { ...read, name: "testCase.list", description: "读取正式用例列表。" },
    { ...read, name: "requirementChange.context", description: "读取需求当前影响，包含执行、用例、失败、缺陷、报告和测试计划。" },
  ] };
  const reply = await searchCodeTools(scoped, { query: "测试计划报告 执行 用例 失败 缺陷" });
  expect(reply.contracts.map(tool => tool.name)).toEqual(["testPlan.report", "testRun.get"]);
  expect(reply.candidates.some(tool => tool.name === "requirementChange.context")).toBe(true);
  const natural = await searchCodeTools(scoped, { query: "读取测试计划的真实报告及执行。统计最新失败用例数与关联缺陷数，并报告passed。" });
  expect(natural.contracts.map(tool => tool.name)).toEqual(["testPlan.report", "testRun.get"]);
});
it.each(["执行详情 get execution", "读取执行详情", "get execution", "get test execution", "test run get"])("执行详情查询优先给出准确读取契约：%s", async query => {
  const run = { ...read, name: "testRun.get", description: "读取执行、固定步骤、逐步实际结果、原始/复测链及关联缺陷。", inputSchema: { type: "object", properties: { projectId: { type: "string" }, runId: { type: "string" } }, required: ["projectId", "runId"], additionalProperties: false } };
  const scoped = { ...access, tools: [
    { ...read, name: "idea.get", description: "读取想法详情" },
    { ...read, name: "plan.getIteration", description: "读取迭代详情" },
    { ...read, name: "testCase.getRevision", description: "读取指定用例版本详情" },
    { ...read, name: "testPlan.report", description: "读取全部尝试与每用例最新结果" },
    run,
    { ...read, kind: "write" as const, name: "testRun.complete", description: "提交测试执行结果" },
  ] };
  const reply = await searchCodeTools(scoped, { query });
  expect(reply.candidates[0]?.name).toBe("testRun.get");
  expect(reply.contracts.map(tool => tool.name)).toEqual(["testRun.get"]);
  expect(reply.contracts[0]?.inputSchema).toEqual(run.inputSchema);
  const forbidden = await searchCodeTools({ ...scoped, canDiscover: async (tool: ToolDef) => tool.name !== "testRun.get" }, { query });
  expect(forbidden.candidates.map(tool => tool.name)).not.toContain("testRun.get");
  expect(forbidden.contracts.map(tool => tool.name)).not.toContain("testRun.get");
});
it("精确契约按允许集过滤，未允许工具拒绝", async () => {
  const reply = await searchCodeTools(access, { names: ["workitem.get"] });
  expect(reply.contracts.map(tool => tool.name)).toEqual(["workitem.get"]);
  await expect(searchCodeTools(access, { names: ["page.get"] })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(searchCodeTools(access, { names: ["made.up"] })).rejects.toMatchObject({ code: "FORBIDDEN", phase: "search" });
});
it("发现不返回全目录，中文业务词可搜索", async () => {
  const reply = await searchCodeTools(access, { query: "延期" });
  expect(reply.candidates.map(tool => tool.name)).toEqual(["workitem.list"]);
  expect(reply.contracts.map(tool => tool.name)).toEqual(["workitem.list"]);
});
it("候选已附完整契约时不重复说明文字，未附契约的候选仍可辨认", async () => {
  const scoped = { ...access, tools: [
    { ...read, name: "workitem.list", description: "查询工作项列表" },
    { ...read, name: "workitem.get", description: "读取工作项详情" },
  ] };
  const reply = await searchCodeTools(scoped, { query: "workitem list" });
  expect(reply.contracts[0]?.description).toBe("查询工作项列表");
  expect(reply.contracts[0]?.inputSchema).toEqual(read.inputSchema);
  expect(reply.candidates.find(tool => tool.name === "workitem.list")).not.toHaveProperty("description");
  expect(reply.candidates.find(tool => tool.name === "workitem.get")).toHaveProperty("description", "读取工作项详情");
});
it("不暴露脚本不能调用的确认或全目录入口", async () => {
  const reply = await searchCodeTools(access, { query: "目录" });
  expect(reply.candidates).toEqual([]);
});
it("写入Schema去掉宿主管理字段", async () => {
  const reply = await searchCodeTools(access, { names: ["workitem.create"] });
  expect(reply.contracts[0].inputSchema.properties).toEqual({ title: { type: "string" } });
  expect(reply.contracts[0].inputSchema.required).toEqual(["title"]);
});
it("精确契约数量和响应字节受限，不裁剪Schema", async () => {
  await expect(searchCodeTools(access, { names: ["a", "b", "c", "d"] })).rejects.toMatchObject({ code: "VALIDATION" });
  await expect(searchCodeTools(access, { names: ["workitem.get"], responseBytes: 10 })).rejects.toMatchObject({ code: "OUTPUT_LIMIT_EXCEEDED" });
});
it("业务查询优先附带跨领域的少量完整契约，避免重复模型发现往返", async () => {
  const scoped = { ...access, tools: [
    { ...read, name: "requirementChange.context", description: "读取需求当前影响" },
    { ...read, name: "requirementChange.get", description: "读取已有变更" },
    { ...read, name: "requirementChange.list", description: "列出变更" },
    { ...read, name: "testCase.get", description: "读取固定用例版本引用" },
  ] };
  const reply = await searchCodeTools(scoped, { query: "需求影响 测试覆盖" });
  expect(reply.contracts.map(tool => tool.name)).toEqual(["requirementChange.context", "testCase.get"]);
});
it("查询响应额度较小时保留候选，不发送截断的Schema", async () => {
  const large = { ...read, name: "workitem.list", description: "查询工作项", inputSchema: { type: "object", description: "x".repeat(2000) } } as ToolDef;
  const reply = await searchCodeTools({ ...access, tools: [large] }, { query: "工作项", responseBytes: 1000 });
  expect(reply.candidates).toHaveLength(1);
  expect(reply.contracts).toEqual([]);
  expect(reply).toHaveProperty("schemaHint");
  const exact = await searchCodeTools({ ...access, tools: [large] }, { names: ["workitem.list"] });
  expect(exact.contracts[0]?.inputSchema).toEqual(large.inputSchema);
});
it("精确契约因调用者额度太小失败时标明搜索阶段，便于安全恢复", async () => {
  await expect(searchCodeTools(access, { names: ["workitem.get"], responseBytes: 10 })).rejects.toMatchObject({ code: "OUTPUT_LIMIT_EXCEEDED", phase: "search" });
});
it("英文业务查询按名称词和翻译元数据匹配，读取不附带无关写契约", async () => {
  const scoped = { ...access, tools: [
    { ...read, name: "requirementChange.context", description: "读取需求当前影响" },
    { ...read, name: "requirementChange.get", description: "读取已有变更" },
    { ...read, name: "testCase.get", description: "读取固定用例版本引用" },
    { ...read, name: "testCase.getRevision", description: "读取指定用例版本" },
    { ...read, kind: "write" as const, name: "workitem.addCollaborator", description: "添加工作项协作者" },
    { ...read, kind: "write" as const, name: "workitem.addProgressUpdate", description: "添加工作项进度" },
  ] };
  const reply = await searchCodeTools(scoped, { query: "requirement change impact work item affected tasks coverage", limit: 5 });
  expect(reply.contracts.slice(0, 2).map(tool => tool.name)).toEqual(["requirementChange.context", "testCase.get"]);
  expect(reply.contracts.every(tool => tool.kind === "read")).toBe(true);
  const exact = await searchCodeTools(scoped, { query: "testCase get requirement reference version", limit: 3 });
  expect(exact.contracts[0].name).toBe("testCase.get");
});
it("写查询仍优先发现其完整准备契约", async () => {
  const reply = await searchCodeTools(access, { query: "create work item", limit: 3 });
  expect(reply.contracts[0].name).toBe("workitem.create");
});
it("仅提及领域英文名称的读取查询不能提升同领域所有写工具", async () => {
  const scoped = { ...access, tools: [
    { ...read, name: "workitem.list", description: "读取工作项列表" },
    { ...read, kind: "write" as const, name: "workitem.update", description: "更新工作项" },
  ] };
  const reply = await searchCodeTools(scoped, { query: "workitem list" });
  expect(reply.candidates[0]?.name).toBe("workitem.list");
  expect(reply.contracts[0]?.name).toBe("workitem.list");
});
it("创建父子任务的整句按操作意图排序，范围与确认模板词不能挤掉创建契约", async () => {
  const scoped = { ...access, tools: [
    ...tools.map(tool => tool.name === "workitem.create" ? { ...tool, description: "新建工作项。**幂等键**；返回完整行（含 key 与 id）。" } : tool),
    { ...read, name: "workitem.children", description: "读取指定工作项的直接子项；先检查父项可见性与令牌项目范围。" },
    { ...read, name: "workitem.comments", description: "读取指定工作项的评论；先检查工作项可见性与令牌项目范围。" },
    { ...read, kind: "write" as const, name: "workitem.transition", description: "流转指定工作项状态；检查项目范围，需用户确认。" },
  ] };
  const reply = await searchCodeTools(scoped, { query: '项目 。必须调用实时业务工具；最后一行输出JSON，无需列出ID。创建标题为“基准父任务”的TASK和标题为“基准子任务”的SUBTASK，子任务必须属于父任务；生成用户可确认建议。确认后用权威工具回读。输出{"created":数字,"linked":布尔值}。', limit: 5 });
  expect(reply.candidates[0]?.name).toBe("workitem.create");
  expect(reply.contracts[0]?.name).toBe("workitem.create");
});
it("显式names优先于宽泛query，只返回所选完整契约，不重复附带发现目录", async () => {
  const reply = await searchCodeTools(access, { names: ["workitem.list"], query: "工作项 创建", limit: 10 });
  expect(reply.candidates).toEqual([]);
  expect(reply.contracts.map(tool => tool.name)).toEqual(["workitem.list"]);
});
it("空查询返回可恢复的有限导航，最小响应额度内仍能继续搜索真实业务契约", async () => {
  const scoped = { ...access, tools: [
    ...Array.from({ length: 14 }, (_, index) => ({ ...read, name: `domain${index}.get`, description: "读取领域资料" })),
    { ...read, name: "requirementChange.context", description: "读取需求当前影响" },
    { ...read, name: "testCase.get", description: "读取用例当前版本与需求引用" },
  ] };
  const navigation = await searchCodeTools(scoped, { limit: 10, responseBytes: 1024 });
  expect(navigation.candidates).toEqual([]);
  expect(navigation.contracts).toEqual([]);
  expect(navigation.domains).toHaveLength(10);
  expect(navigation).toHaveProperty("schemaHint", expect.any(String));
  expect(Buffer.byteLength(JSON.stringify(navigation))).toBeLessThanOrEqual(1024);
  const found = await searchCodeTools(scoped, { query: "需求影响 测试覆盖" });
  expect(found.contracts.map(tool => tool.name).sort()).toEqual(["requirementChange.context", "testCase.get"]);
});
it("中文整句按业务词分词，当前读取优先于历史版本", async () => {
  const scoped = { ...access, tools: [
    { ...read, name: "requirementChange.context", description: "读取需求当前影响" },
    { ...read, name: "testCase.get", description: "读取用例当前版本与需求引用" },
    { ...read, name: "testCase.getRevision", description: "读取历史版本步骤" },
    { ...read, name: "automation.testRule", description: "预演自动化规则" },
  ] };
  const reply = await searchCodeTools(scoped, { query: "读取需求的当前影响以及正式用例的固定需求版本引用，统计关联任务数量。" });
  expect(reply.contracts.map(tool => tool.name).sort()).toEqual(["requirementChange.context", "testCase.get"]);
  expect(reply.contracts.map(tool => tool.name)).not.toContain("automation.testRule");
});
