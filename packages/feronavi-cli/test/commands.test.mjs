import test from "node:test";
import assert from "node:assert/strict";
import { readFile, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fixture, invoke, PROJECT, ITEM, MEMBER } from "./helpers.mjs";
test("login validates identity before atomically persisting protected credentials", async (t) => {
  const f = await fixture(t);
  const r = await invoke(
    ["auth", "login", "--url", f.url, "--project", PROJECT],
    f,
  );
  assert.equal(r.code, 0);
  const path = f.env.FERONAVI_CONFIG;
  const saved = JSON.parse(await readFile(path, "utf8"));
  assert.equal(saved.token, "fero_PRIVATE_TOKEN");
  assert.equal(saved.endpoint, f.url + "/api/v1/mcp/code");
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.equal((await stat(f.dir)).mode & 0o777, 0o700);
  assert.doesNotMatch(r.out, /fero_PRIVATE_TOKEN/u);
});
test("failed login leaves saved credentials untouched", async (t) => {
  const f = await fixture(t, {
    protocol: async (req, res) => {
      res.statusCode = 401;
      res.end();
      return true;
    },
  });
  const old = '{"token":"old-token","endpoint":"http://localhost/code"}';
  await writeFile(f.env.FERONAVI_CONFIG, old);
  const r = await invoke(["auth", "login", "--url", f.url], f);
  assert.equal(r.code, 3);
  assert.equal(await readFile(f.env.FERONAVI_CONFIG, "utf8"), old);
});
test("saved credentials work when env address and token are absent; logout is local", async (t) => {
  const f = await fixture(t);
  await writeFile(
    f.env.FERONAVI_CONFIG,
    JSON.stringify({ endpoint: f.url + "/saved", token: "fero_PRIVATE_TOKEN" }),
  );
  const env = { FERONAVI_URL: undefined, FERONAVI_TOKEN: undefined };
  assert.equal((await invoke(["auth", "status"], f, { env })).code, 0);
  const count = f.calls.length;
  assert.equal((await invoke(["auth", "logout"], f, { env })).code, 0);
  assert.equal(f.calls.length, count);
  assert.equal((await invoke(["project", "list"], f, { env })).code, 2);
});
test("assignee me uses whoami member ID and values are explicit input", async (t) => {
  const seen = [];
  const f = await fixture(t, {
    business: async (name, params, exec) => {
      seen.push({ name, params });
      if (name === "whoami") return { member: { id: MEMBER } };
      assert.deepEqual(params, {
        projectId: PROJECT,
        assigneeId: MEMBER,
        iterationId: ITEM,
        statusKey: "TODO",
        type: "TASK",
        q: 'quote"; throw secret',
      });
      assert.ok(!exec.code.includes('quote"; throw secret'));
      assert.ok(!exec.code.includes(PROJECT));
      return { items: [], total: 0 };
    },
  });
  const r = await invoke(
    [
      "work-item",
      "list",
      "--project",
      PROJECT,
      "--assignee",
      "me",
      "--iteration",
      ITEM,
      "--status",
      "TODO",
      "--type",
      "TASK",
      "--query",
      'quote"; throw secret',
    ],
    f,
  );
  assert.equal(r.code, 0);
  assert.deepEqual(
    seen.map((s) => s.name),
    ["whoami", "workitem.list"],
  );
});
for (const [args, name, params, data] of [
  [
    ["project", "get", PROJECT],
    "project.get",
    { projectId: PROJECT },
    { id: PROJECT },
  ],
  [
    ["project", "members", PROJECT],
    "project.members",
    { projectId: PROJECT },
    { members: [] },
  ],
  [
    ["work-item", "get", ITEM],
    "workitem.get",
    { workItemId: ITEM },
    { workItem: { id: ITEM }, allowedTransitions: [] },
  ],
  [
    ["docs", "list", "--project", PROJECT],
    "page.list",
    { projectId: PROJECT },
    { pages: [] },
  ],
  [["docs", "get", ITEM], "page.get", { pageId: ITEM }, { id: ITEM }],
  [
    ["docs", "search", "keyword", "--project", PROJECT, "--limit", "4"],
    "knowledge.search",
    { projectId: PROJECT, q: "keyword", limit: 4 },
    { hits: [] },
  ],
  [
    ["iteration", "list", "--project", PROJECT],
    "plan.listIterations",
    { projectId: PROJECT },
    { iterations: [] },
  ],
  [
    ["release", "list", "--project", PROJECT],
    "plan.listReleases",
    { projectId: PROJECT },
    { releases: [] },
  ],
  [
    ["release", "check", ITEM, "--project", PROJECT],
    "delivery.releaseGate",
    { projectId: PROJECT, releaseId: ITEM },
    { passed: false, checks: [{ passed: false, reason: "No evidence" }] },
  ],
])
  test(`business command ${args.slice(0, 2).join(" ")} follows real schema`, async (t) => {
    const f = await fixture(t, {
      business: async (n, p) => {
        assert.equal(n, name);
        assert.deepEqual(p, params);
        return data;
      },
    });
    const r = await invoke(args, f);
    assert.equal(r.code, name === "delivery.releaseGate" ? 5 : 0);
    assert.deepEqual(r.data.data, data);
  });
test("code resource request and cancel return real server structures", async (t) => {
  const f = await fixture(t);
  assert.equal(
    (await invoke(["code", "request", "existing"], f)).data.execution.requestId,
    "existing",
  );
  const r = await invoke(["code", "cancel", "existing"], f);
  assert.deepEqual(r.data, {
    accepted: true,
    prevented: false,
    status: "running",
  });
  assert.equal(
    f.calls.at(-1).url,
    "/proxy/api/v1/mcp/code/requests/existing/cancel",
  );
});
test("code search batches more than three exact names", async (t) => {
  const f = await fixture(t);
  const r = await invoke(
    [
      "code",
      "search",
      "work",
      "--names",
      "project.list,workitem.list,page.list,whoami",
    ],
    f,
  );
  assert.equal(r.code, 0);
  assert.equal(r.data.contracts.length, 4);
});
test("code execute reads source and explicit JSON file without rewriting code", async (t) => {
  const f = await fixture(t);
  const file = join(f.dir, "read.js"),
    input = join(f.dir, "input.json");
  await writeFile(file, "return {value:input.title};");
  await writeFile(input, '{"title":"literal"}');
  const r = await invoke(
    [
      "code",
      "execute",
      "--file",
      file,
      "--input-file",
      input,
      "--request-id",
      "user-request",
    ],
    f,
  );
  assert.equal(r.code, 0);
  assert.equal(r.data.result.value, "literal");
  assert.equal(r.data.execution.requestId, "user-request");
});
