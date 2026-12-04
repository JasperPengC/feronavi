import test from "node:test";
import assert from "node:assert/strict";
import {
  fixture,
  invoke,
  planState,
  PROJECT,
  ITEM,
  MEMBER,
  PLAN,
  HASH,
} from "./helpers.mjs";
const commit = [
  "plan",
  "commit",
  PLAN,
  "--hash",
  HASH,
  "--version",
  "1",
  "--request-id",
  "commit-recovery",
];
test("create prepares complete fixed plan with default TASK and never commits", async (t) => {
  const f = await fixture(t, {
    business: async (name, p, a) => {
      assert.equal(name, "workitem.create");
      assert.deepEqual(p, {
        projectId: PROJECT,
        type: "TASK",
        title: 'a " title',
        description: "body",
        priority: "HIGH",
        assigneeId: MEMBER,
        iterationId: ITEM,
        releaseId: ITEM,
        startDate: "2026-12-04",
        dueDate: "2026-12-05",
      });
      assert.ok(!a.code.includes(PROJECT));
      return { stepId: ITEM };
    },
  });
  const r = await invoke(
    [
      "work-item",
      "create",
      "--project",
      PROJECT,
      "--title",
      'a " title',
      "--description",
      "body",
      "--priority",
      "HIGH",
      "--assignee",
      MEMBER,
      "--iteration",
      ITEM,
      "--release",
      ITEM,
      "--start-date",
      "2026-12-04",
      "--due-date",
      "2026-12-05",
    ],
    f,
  );
  assert.equal(r.code, 0);
  assert.equal(r.data.plan.planId, PLAN);
  assert.ok(!f.calls.some((c) => c.message?.params?.name === "code.commit"));
  assert.match(r.err, /尚未写入/u);
});
test("update maps expectedVersion without unsupported assignee/status", async (t) => {
  const f = await fixture(t, {
    business: async (name, p) => {
      assert.equal(name, "workitem.update");
      assert.deepEqual(p, {
        workItemId: ITEM,
        expectedVersion: 3,
        title: "new",
      });
    },
  });
  const r = await invoke(
    ["work-item", "update", ITEM, "--expected-version", "3", "--title", "new"],
    f,
  );
  assert.equal(r.code, 0);
  assert.ok(r.data.plan);
});
test("plan show returns full server document", async (t) => {
  const f = await fixture(t);
  const r = await invoke(["plan", "show", PLAN], f);
  assert.equal(r.code, 0);
  assert.deepEqual(r.data, planState());
});
for (const [tty, answer] of [
  [false, "yes"],
  [true, "no"],
  [true, null],
])
  test(`commit refuses unsafe confirmation tty=${tty}, answer=${answer}`, async (t) => {
    const f = await fixture(t);
    const r = await invoke(commit, f, { tty, answer });
    assert.equal(r.code, 5);
    assert.ok(!f.calls.some((c) => c.message?.params?.name === "code.commit"));
  });
test("commit presents complete parameters and dependencies before consuming human yes", async (t) => {
  const f = await fixture(t);
  const r = await invoke(commit, f, {
    tty: true,
    onStderr: (err) => {
      if (/yes/u.test(err)) {
        assert.match(err, /Entire description/u);
        assert.match(err, /dependency/u);
        assert.match(err, new RegExp(MEMBER));
      }
    },
  });
  assert.equal(r.code, 0);
  assert.equal(r.data.state.status, "succeeded");
  assert.deepEqual(r.data.state.steps[0].result.output, { id: ITEM });
  assert.equal(r.data.receipt.execution.requestId, "commit-recovery");
  assert.equal(
    f.calls.filter((c) => c.message?.params?.name === "code.commit").length,
    1,
  );
  assert.equal(f.calls.at(-1).message.method, "resources/read");
});
test("binding mismatch never sends commit", async (t) => {
  const f = await fixture(t);
  const r = await invoke(
    ["plan", "commit", PLAN, "--hash", "b".repeat(64), "--version", "1"],
    f,
    { tty: true },
  );
  assert.equal(r.code, 1);
  assert.ok(!f.calls.some((c) => c.message?.params?.name === "code.commit"));
});
for (const status of ["partially_succeeded", "unknown", "blocked", "failed"])
  test(`commit ${status} retains actual receipt and exits 5`, async (t) => {
    const f = await fixture(t, { commitStatus: status });
    const r = await invoke(commit, f, { tty: true });
    assert.equal(r.code, 5);
    assert.equal(r.data.state.status, status);
    assert.ok(r.data.receipt);
  });
test("already succeeded commit only reads existing verified receipt", async (t) => {
  const f = await fixture(t, { state: planState("succeeded") });
  const r = await invoke(commit, f);
  assert.equal(r.code, 0);
  assert.equal(r.data.receipt, null);
  assert.equal(r.data.state.status, "succeeded");
  assert.ok(!f.calls.some((c) => c.message?.params?.name === "code.commit"));
});
test("lost commit response carries recovery ID and never retries", async (t) => {
  const f = await fixture(t, {
    protocol: async (req, res, m) => {
      if (m?.params?.name !== "code.commit") return false;
      res.destroy();
      return true;
    },
  });
  const r = await invoke(commit, f, { tty: true });
  assert.equal(r.code, 4);
  assert.match(r.err, /commit-recovery/u);
  assert.equal(
    f.calls.filter((c) => c.message?.params?.name === "code.commit").length,
    1,
  );
});
for (const total of [205, 901])
  test(`iteration report reads pages accurately total=${total}`, async (t) => {
    const pages = [];
    const f = await fixture(t, {
      business: async (name, p) => {
        if (name === "project.members")
          return {
            members: [
              {
                id: MEMBER,
                name: "Alice",
                username: "alice",
                role_key: null,
                role_name: null,
              },
            ],
          };
        if (name === "plan.listIterations") {
          assert.deepEqual(p, { projectId: PROJECT });
          return {
            iterations: [{ id: ITEM, projectId: PROJECT, name: "Sprint" }],
          };
        }
        assert.equal(name, "workitem.list");
        assert.equal(p.pageSize, 100);
        assert.equal(p.iterationId, ITEM);
        assert.equal(p.projectId, PROJECT);
        pages.push(p.page);
        return {
          items: Array.from(
            { length: Math.min(100, total - (p.page - 1) * 100) },
            (_, i) => ({
              id: String((p.page - 1) * 100 + i),
              statusKey: i % 2 ? "DONE" : "TODO",
              assigneeId: i % 2 ? MEMBER : null,
              assigneeName: i % 2 ? "Alice" : null,
            }),
          ),
          total,
        };
      },
    });
    const r = await invoke(
      ["iteration", "report", ITEM, "--project", PROJECT],
      f,
    );
    assert.equal(r.code, total > 800 ? 5 : 0);
    assert.equal(r.data.data.total, total);
    assert.equal(r.data.data.fetched, Math.min(total, 800));
    assert.equal(r.data.data.complete, total <= 800);
    assert.deepEqual(
      pages,
      total === 205 ? [1, 2, 3] : [1, 2, 3, 4, 5, 6, 7, 8],
    );
    assert.deepEqual(
      r.data.data.byStatus,
      total === 205
        ? [
            { statusKey: "TODO", count: 103 },
            { statusKey: "DONE", count: 102 },
          ]
        : [
            { statusKey: "TODO", count: 400 },
            { statusKey: "DONE", count: 400 },
          ],
    );
    assert.equal(
      r.data.data.byAssignee.find((x) => x.assigneeId === null).count,
      total === 205 ? 103 : 400,
    );
  });
test("iteration report verifies project membership before listing work items", async (t) => {
  const seen = [];
  const f = await fixture(t, {
    business: async (name) => {
      seen.push(name);
      return { iterations: [] };
    },
  });
  const r = await invoke(
    ["iteration", "report", ITEM, "--project", PROJECT],
    f,
  );
  assert.equal(r.code, 1);
  assert.deepEqual(seen, ["plan.listIterations"]);
});
test("report combines successful pagination facts across more than four pages", async (t) => {
  const f = await fixture(t, {
    business: async (name, p) =>
      name === "project.members"
        ? {
            members: [
              {
                id: MEMBER,
                name: "Alice",
                username: "alice",
                role_key: null,
                role_name: null,
              },
            ],
          }
        : name === "plan.listIterations"
          ? { iterations: [{ id: ITEM, projectId: PROJECT }] }
          : {
              items: Array.from({ length: p.page < 5 ? 100 : 50 }, (_, i) => ({
                id: String((p.page - 1) * 100 + i),
                statusKey: "TODO",
                assigneeId: null,
                assigneeName: null,
              })),
              total: 450,
            },
  });
  const r = await invoke(
    ["iteration", "report", ITEM, "--project", PROJECT],
    f,
  );
  assert.equal(r.code, 0);
  assert.equal(r.data.data.complete, true);
  assert.equal(r.data.data.fetched, 450);
  assert.equal(r.data.executions.length, 2);
  assert.ok(r.data.executions.every((e) => e.incomplete));
  assert.equal(
    r.data.facts.filter((f) => f.toolName === "workitem.list").length,
    5,
  );
  assert.ok(
    r.data.facts
      .filter((f) => f.toolName === "workitem.list")
      .every((f) => !f.complete),
  );
  assert.deepEqual(r.data.data.byStatus, [{ statusKey: "TODO", count: 450 }]);
});
test("unverified successful state is never successful exit", async (t) => {
  const state = planState("succeeded");
  state.steps[0].verification = "unverified";
  const f = await fixture(t, { state });
  const r = await invoke(commit, f);
  assert.equal(r.code, 5);
  assert.ok(!f.calls.some((c) => c.message?.params?.name === "code.commit"));
});
test("report deduplicates shifted pages and reports incomplete coverage", async (t) => {
  const f = await fixture(t, {
    business: async (name, p) =>
      name === "project.members"
        ? { members: [] }
        : name === "plan.listIterations"
          ? { iterations: [{ id: ITEM, projectId: PROJECT }] }
          : {
              items: Array.from(
                { length: p.page === 1 ? 100 : p.page === 2 ? 1 : 0 },
                (_, i) => ({
                  id: p.page === 1 ? String(i) : "99",
                  statusKey: "TODO",
                  assigneeId: null,
                  assigneeName: null,
                }),
              ),
              total: 101,
            },
  });
  const r = await invoke(
    ["iteration", "report", ITEM, "--project", PROJECT],
    f,
  );
  assert.equal(r.code, 5);
  assert.equal(r.data.data.complete, false);
  assert.deepEqual(r.data.data.byStatus, [{ statusKey: "TODO", count: 100 }]);
  assert.ok(!Object.hasOwn(r.data.data, "seenIds"));
});
test("report never claims completeness when page totals change", async (t) => {
  const f = await fixture(t, {
    business: async (name, p) =>
      name === "plan.listIterations"
        ? { iterations: [{ id: ITEM, projectId: PROJECT }] }
        : {
            items: Array.from({ length: p.page === 1 ? 100 : 1 }, (_, i) => ({
              id: String((p.page - 1) * 100 + i),
              statusKey: "TODO",
              assigneeId: null,
              assigneeName: null,
            })),
            total: p.page === 1 ? 102 : 101,
          },
  });
  const r = await invoke(
    ["iteration", "report", ITEM, "--project", PROJECT],
    f,
  );
  assert.equal(r.code, 5);
  assert.equal(r.data.data.complete, false);
});
test("interrupting human confirmation exits 130 and never commits", async (t) => {
  const { run } = await import("../lib/cli.mjs");
  const { PassThrough } = await import("node:stream");
  const controller = new AbortController(),
    f = await fixture(t);
  const stdin = new PassThrough(),
    stdout = new PassThrough(),
    stderr = new PassThrough();
  stdin.isTTY = true;
  stderr.isTTY = true;
  stderr.on("data", (chunk) => {
    if (String(chunk).includes("输入 yes")) {
      controller.abort();
      setImmediate(() => stdin.end());
    }
  });
  const code = await run([...commit, "--json"], {
    env: f.env,
    stdin,
    stdout,
    stderr,
    signal: controller.signal,
  });
  assert.equal(code, 130);
  assert.ok(!f.calls.some((c) => c.message?.params?.name === "code.commit"));
});
test("report resolves assignee names from project.members because list schema has no name", async (t) => {
  const f = await fixture(t, {
    business: async (name, _p) => {
      if (name === "plan.listIterations")
        return { iterations: [{ id: ITEM, projectId: PROJECT }] };
      if (name === "project.members")
        return {
          members: [
            {
              id: MEMBER,
              name: "Alice",
              username: "alice",
              role_key: null,
              role_name: null,
            },
          ],
        };
      assert.equal(name, "workitem.list");
      return {
        items: [{ id: ITEM, statusKey: "TODO", assigneeId: MEMBER }],
        total: 1,
      };
    },
  });
  const r = await invoke(
    ["iteration", "report", ITEM, "--project", PROJECT],
    f,
  );
  assert.equal(r.code, 0);
  assert.deepEqual(r.data.data.byAssignee, [
    { assigneeId: MEMBER, assigneeName: "Alice", count: 1 },
  ]);
  assert.equal(r.data.executions[0].calls, 3);
});
test("report groups matching original and revalidation pagination facts", async (t) => {
  const f = await fixture(t, {
    business: async (name, _p) =>
      name === "plan.listIterations"
        ? { iterations: [{ id: ITEM, projectId: PROJECT }] }
        : name === "project.members"
          ? { members: [] }
          : {
              items: [{ id: ITEM, statusKey: "TODO", assigneeId: null }],
              total: 1,
            },
    transformReply: async (value, name) => {
      if (name === "code.execute")
        value.facts = [
          ...value.facts,
          ...value.facts.map((fact) => ({ ...fact })),
        ];
      return value;
    },
  });
  const r = await invoke(
    ["iteration", "report", ITEM, "--project", PROJECT],
    f,
  );
  assert.equal(r.code, 0);
  assert.equal(r.data.data.complete, true);
  assert.equal(r.data.data.fetched, 1);
  assert.equal(
    r.data.facts.filter((f) => f.toolName === "workitem.list").length,
    2,
  );
});
test("report refuses changed pagination totals during revalidation", async (t) => {
  const f = await fixture(t, {
    business: async (name, _p) =>
      name === "plan.listIterations"
        ? { iterations: [{ id: ITEM, projectId: PROJECT }] }
        : name === "project.members"
          ? { members: [] }
          : {
              items: [{ id: ITEM, statusKey: "TODO", assigneeId: null }],
              total: 1,
            },
    transformReply: async (value, name) => {
      if (name === "code.execute")
        value.facts = [
          ...value.facts,
          ...value.facts
            .filter((f) => f.toolName === "workitem.list")
            .map((fact) => ({
              ...fact,
              pagination: { ...fact.pagination, total: 2 },
            })),
        ];
      return value;
    },
  });
  const r = await invoke(
    ["iteration", "report", ITEM, "--project", PROJECT],
    f,
  );
  assert.equal(r.code, 5);
  assert.equal(r.data.data.complete, false);
});
