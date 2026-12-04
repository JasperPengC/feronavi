import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { checkProject } from "./args.mjs";
import { CliError, argumentError } from "./errors.mjs";
import { commitPlan } from "./plans.mjs";
import { saveConfig } from "./config.mjs";
const names = {
  "auth login": "whoami",
  "auth status": "whoami",
  "project list": "project.list",
  "project get": "project.get",
  "project members": "project.members",
  "work-item list": "workitem.list",
  "work-item get": "workitem.get",
  "work-item create": "workitem.create",
  "work-item update": "workitem.update",
  "docs list": "page.list",
  "docs get": "page.get",
  "docs search": "knowledge.search",
  "iteration list": "plan.listIterations",
  "release list": "plan.listReleases",
  "release check": "delivery.releaseGate",
};
const mappings = {
  project: "projectId",
  assignee: "assigneeId",
  iteration: "iterationId",
  release: "releaseId",
  status: "statusKey",
  query: "q",
  type: "type",
  title: "title",
  description: "description",
  priority: "priority",
  parent: "parentId",
  "start-date": "startDate",
  "due-date": "dueDate",
  "expected-version": "expectedVersion",
  page: "page",
  "page-size": "pageSize",
  limit: "limit",
};
export function envelope(reply) {
  return {
    data: reply.result,
    execution: reply.execution,
    facts: reply.facts,
    plan: reply.plan,
  };
}
async function fileText(path, limit) {
  let text;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new CliError("ARGUMENT_ERROR", "输入文件不存在或无法读取", 2);
  }
  if (Buffer.byteLength(text) > limit)
    throw new CliError("ARGUMENT_ERROR", "输入文件超过大小限制", 2);
  return text;
}
export async function prepareFiles(parsed) {
  const options = parsed.options;
  if (options["description-file"] !== undefined)
    options.description = await fileText(
      options["description-file"],
      64 * 1024,
    );
  if (parsed.command === "code execute") {
    parsed.code = await fileText(options.file, 32 * 1024);
    if (options["input-file"] !== undefined)
      options.input = await fileText(options["input-file"], 64 * 1024);
    if (options.input !== undefined) {
      try {
        parsed.input = JSON.parse(options.input);
      } catch {
        throw argumentError();
      }
      if (Buffer.byteLength(JSON.stringify(parsed.input)) > 64 * 1024)
        throw argumentError();
    }
  }
}
const reportCode = `
let summary=input.summary;
if(!summary){
  const value=await api.call("plan.listIterations",{projectId:input.projectId});
  const iteration=value.iterations.find(item=>item.id===input.iterationId && item.projectId===input.projectId);
  if(!iteration)return {iteration:null,total:0,fetched:0,complete:false,byStatus:[],byAssignee:[]};
  summary={iteration,total:0,fetched:0,complete:false,byStatus:[],byAssignee:[],seenIds:[],consistent:true};
}
const members=(await api.call("project.members",{projectId:input.projectId})).members;
for(let page=input.page;page<input.page+input.pages && page<=8;page++){
  const value=await api.call("workitem.list",{projectId:input.projectId,iterationId:input.iterationId,page,pageSize:100});
  summary.total=value.total;
  for(const item of value.items){
    if(summary.seenIds.includes(item.id)){summary.consistent=false;continue;}
    summary.seenIds.push(item.id);
    const statusKey=item.statusKey;
    let status=summary.byStatus.find(value=>value.statusKey===statusKey);
    if(!status){status={statusKey,count:0};summary.byStatus.push(status);}status.count++;
    const assigneeId=item.assigneeId??null;
    const member=assigneeId===null?null:members.find(value=>value.id===assigneeId);
    const assigneeName=member?member.name:null;
    let assignee=summary.byAssignee.find(value=>value.assigneeId===assigneeId);
    if(!assignee){assignee={assigneeId,assigneeName,count:0};summary.byAssignee.push(assignee);}assignee.count++;
  }
  summary.fetched+=value.items.length;
  summary.complete=summary.fetched>=summary.total;
  if(summary.complete || !value.items.length)break;
}
return summary;`;
async function iterationReport(client, config, id, requestId) {
  await client.discover(
    ["plan.listIterations", "workitem.list", "project.members"],
    {
      "plan.listIterations": "read",
      "workitem.list": "read",
      "project.members": "read",
    },
    requestId,
  );
  let summary = null,
    last;
  const executions = [],
    facts = [];
  for (let page = 1; page <= 8;) {
    const pages = page === 1 ? 2 : Math.min(3, 9 - page);
    last = await client.execute(
      reportCode,
      {
        projectId: config.project,
        iterationId: id,
        page,
        pages,
        summary,
      },
      page === 1 ? requestId : randomUUID(),
    );
    executions.push(last.execution);
    facts.push(...last.facts);
    summary = last.result;
    if (summary?.iteration === null)
      throw new CliError(
        "NOT_FOUND",
        "该项目中不存在指定迭代",
        1,
        last.execution.requestId,
      );
    if (
      !summary ||
      !Number.isSafeInteger(summary.fetched) ||
      typeof summary.complete !== "boolean"
    )
      throw new CliError(
        "PROTOCOL_ERROR",
        "迭代报告返回格式不合法",
        4,
        last.execution.requestId,
      );
    if (summary.complete || last.execution.status !== "completed") break;
    page += pages;
  }
  const observedPages = facts.filter(
    (item) => item.toolName === "workitem.list" && item.phase === "read",
  );
  const grouped = new Map();
  let consistentReads = true;
  for (const fact of observedPages) {
    const page = fact.pagination?.page,
      prior = grouped.get(page);
    if (
      prior &&
      (prior.parametersHash !== fact.parametersHash ||
        ["page", "pageSize", "total", "returned"].some(
          (key) => prior.pagination[key] !== fact.pagination?.[key],
        ))
    )
      consistentReads = false;
    if (!prior) grouped.set(page, fact);
  }
  const pageFacts = [...grouped.values()].sort(
    (left, right) => left.pagination?.page - right.pagination?.page,
  );
  const paginationValid =
    consistentReads &&
    pageFacts.length === Math.max(1, Math.ceil(summary.fetched / 100)) &&
    pageFacts.every(
      (fact, index) =>
        fact.pagination?.page === index + 1 &&
        fact.pagination?.pageSize === 100 &&
        fact.pagination?.total === summary.total &&
        Number.isSafeInteger(fact.pagination?.returned) &&
        fact.pagination.returned >= 0 &&
        fact.pagination.returned <= 100,
    ) &&
    pageFacts.reduce((count, fact) => count + fact.pagination.returned, 0) ===
      summary.fetched;
  const complete =
    summary.complete &&
    summary.consistent &&
    summary.fetched === summary.total &&
    executions.every((item) => item.status === "completed") &&
    facts.every(
      (item) =>
        !item.error && (item.toolName === "workitem.list" || item.complete),
    ) &&
    paginationValid &&
    facts.some(
      (item) => item.toolName === "plan.listIterations" && item.complete,
    );
  const { seenIds: _seenIds, consistent: _consistent, ...report } = summary;
  summary = { ...report, complete };
  return {
    value: {
      data: summary,
      execution: last.execution,
      executions,
      facts,
      plan: last.plan,
    },
    exitCode: complete ? 0 : 5,
  };
}
export async function dispatch(parsed, config, client, { env, stdin, stderr }) {
  const { command, args, options } = parsed,
    requestId = options["request-id"] ?? randomUUID();
  checkProject(command, config.project);
  if (command === "plan commit")
    return commitPlan(client, args[0], options, stdin, stderr);
  if (command === "plan show")
    return {
      value: await client.resource("plans", args[0], requestId),
      exitCode: 0,
    };
  if (command === "code request")
    return {
      value: await client.resource("requests", args[0], args[0]),
      exitCode: 0,
    };
  if (command === "code cancel")
    return { value: await client.cancel(args[0]), exitCode: 0 };
  if (command === "code execute") {
    const value = await client.execute(parsed.code, parsed.input, requestId);
    return { value, exitCode: value.execution.incomplete ? 5 : 0 };
  }
  if (command === "code search") {
    if (!options.names)
      return {
        value: await client.search({ query: args[0] }, requestId),
        exitCode: 0,
      };
    let value;
    for (let offset = 0; offset < options.names.length; offset += 3) {
      const next = await client.search(
        { query: args[0], names: options.names.slice(offset, offset + 3) },
        requestId,
      );
      value = value
        ? { ...value, contracts: [...value.contracts, ...next.contracts] }
        : next;
    }
    return { value, exitCode: 0 };
  }
  if (command === "iteration report")
    return iterationReport(client, config, args[0], requestId);
  const name = names[command],
    write = ["work-item create", "work-item update"].includes(command);
  const contracts = [name];
  if (options.assignee === "me") contracts.unshift("whoami");
  await client.discover(
    contracts,
    Object.fromEntries(
      contracts.map((name) => [
        name,
        write && name !== "whoami" ? "write" : "read",
      ]),
    ),
    requestId,
  );
  const parameters = {};
  for (const [key, target] of Object.entries(mappings))
    if (options[key] !== undefined) parameters[target] = options[key];
  if (
    [
      "work-item list",
      "work-item create",
      "docs list",
      "docs search",
      "iteration list",
      "release list",
      "release check",
    ].includes(command)
  )
    parameters.projectId = config.project;
  else delete parameters.projectId;
  if (["project get", "project members"].includes(command))
    parameters.projectId = args[0];
  if (["work-item get", "work-item update"].includes(command))
    parameters.workItemId = args[0];
  if (command === "docs get") parameters.pageId = args[0];
  if (command === "docs search") parameters.q = args[0];
  if (command === "release check") parameters.releaseId = args[0];
  if (command === "work-item create") parameters.type ??= "TASK";
  const code =
    (options.assignee === "me"
      ? 'const identity=await api.call("whoami",{}); input.assigneeId=identity.member.id; '
      : "") +
    (write
      ? `await api.propose(${JSON.stringify(name)},input); return {prepared:true};`
      : `return await api.call(${JSON.stringify(name)},input);`);
  const result = await client.execute(code, parameters, requestId);
  if (write && !result.plan)
    throw new CliError(
      "PROTOCOL_ERROR",
      "写操作没有返回保存计划",
      4,
      requestId,
    );
  const value = envelope(result);
  if (command === "auth login" || command === "auth status")
    value.data = { ...value.data, endpoint: config.endpoint };
  if (command === "auth login")
    await saveConfig(env, {
      endpoint: config.endpoint,
      token: config.token,
      ...(config.project ? { project: config.project } : {}),
    });
  if (write)
    stderr.write(
      "计划已准备，尚未写入。请用 plan show 查看完整计划，再由用户确认 plan commit。\n",
    );
  return {
    value,
    exitCode:
      result.execution.status !== "completed" ||
      (command === "release check" && result.result?.passed !== true)
        ? 5
        : 0,
  };
}
