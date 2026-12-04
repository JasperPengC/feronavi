import { createServer } from "node:http";
import { PassThrough } from "node:stream";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { run } from "../lib/cli.mjs";
export const PROJECT = "00000000-0000-4000-8000-000000000001",
  ITEM = "00000000-0000-4000-8000-000000000002",
  MEMBER = "00000000-0000-4000-8000-000000000003",
  PLAN = "00000000-0000-4000-8000-000000000004",
  HASH = "a".repeat(64);
export const reply = (
  result,
  requestId = "read-1",
  plan = null,
  status = "completed",
) => ({
  version: 1,
  result,
  facts: [
    {
      toolName: "fixture",
      phase: "read",
      observedAt: "2026-12-04T00:00:00Z",
      parametersHash: HASH,
      complete: true,
    },
  ],
  execution: {
    executionId: ITEM,
    requestId,
    status,
    calls: 1,
    incomplete: false,
  },
  plan,
});
export function planState(status = "prepared") {
  return {
    version: 1,
    document: {
      formatVersion: 1,
      id: PLAN,
      version: 1,
      generation: ITEM,
      memberId: MEMBER,
      origin: "token",
      credentialScope: "token:fixture",
      projectIds: [PROJECT],
      expiresAt: "2026-12-04T01:00:00Z",
      sourceHash: HASH,
      steps: [
        {
          stepId: ITEM,
          toolName: "workitem.create",
          parameters: {
            projectId: PROJECT,
            type: "TASK",
            title: "Entire title",
            description: "Entire description",
            assigneeId: MEMBER,
          },
          policyVersion: HASH,
          preparation: { expectedVersion: 1, dependency: { id: PROJECT } },
          title: "Create task",
        },
      ],
    },
    hash: HASH,
    status,
    steps: [
      {
        stepId: ITEM,
        status: status === "succeeded" ? "succeeded" : "pending",
        verification: status === "succeeded" ? "verified" : "unverified",
        result:
          status === "succeeded"
            ? { output: { id: ITEM }, receipt: { created: true } }
            : null,
        error: null,
        startedAt: null,
        endedAt: null,
      },
    ],
  };
}
export async function fixture(
  t,
  {
    business = async (name) =>
      name === "whoami"
        ? {
            member: { id: MEMBER, name: "Alice", username: "alice" },
            tokenTier: "full",
            projectWhitelist: [],
            permissions: [],
            timezone: "Asia/Shanghai",
            locale: "zh",
            visibleProjects: [],
          }
        : { items: [], total: 0 },
    protocol,
    state = planState(),
    commitStatus = "succeeded",
    transformReply,
  } = {},
) {
  const calls = [],
    granted = new Set(),
    dir = await mkdtemp(join(tmpdir(), "feronavi-cli-"));
  let current = state;
  const server = createServer(async (req, res) => {
    try {
      let text = "";
      for await (const chunk of req) text += chunk;
      const message = text ? JSON.parse(text) : null;
      calls.push({
        method: req.method,
        url: req.url,
        message,
        authorization: req.headers.authorization,
      });
      if (protocol && (await protocol(req, res, message, calls))) return;
      assert.equal(req.headers.authorization, "Bearer fero_PRIVATE_TOKEN");
      if (req.url.includes("/requests/") && req.url.endsWith("/cancel")) {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            accepted: true,
            prevented: false,
            status: "running",
          }),
        );
        return;
      }
      assert.equal(req.method, "POST");
      assert.equal(message.jsonrpc, "2.0");
      if (message.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      let result;
      if (message.method === "initialize")
        result = {
          protocolVersion: "2024-11-05",
          serverInfo: { name: "feronavi-code", version: "1.0.0" },
          capabilities: {
            tools: {},
            resources: {},
            experimental: {
              feronaviCodeMode: {
                version: 1,
                cancellation: "http",
                stateResources: true,
              },
            },
          },
        };
      else if (message.method === "resources/read") {
        const uri = message.params.uri;
        result = {
          contents: [
            {
              uri,
              mimeType: "application/json",
              text: JSON.stringify(
                uri.includes("/plans/")
                  ? current
                  : reply({ known: true }, "existing"),
              ),
            },
          ],
        };
      } else {
        assert.equal(message.method, "tools/call");
        const { name, arguments: a } = message.params;
        let value;
        if (name === "code.search") {
          const names = a.names ?? [];
          assert.ok(names.length <= 3);
          for (const name of names) granted.add(name);
          value = {
            version: 1,
            candidates: [],
            domains: [],
            contracts: names.map((name) => ({
              name,
              description: "fixture contract",
              kind: ["workitem.create", "workitem.update"].includes(name)
                ? "write"
                : "read",
              inputSchema: { type: "object" },
              outputSchema: { type: "object" },
              version: HASH,
            })),
          };
        } else if (name === "code.execute") {
          assert.equal(typeof a.requestId, "string");
          assert.ok(a.requestId.length);
          const facts = [];
          const api = {
            call: async (name, params) => {
              assert.ok(granted.has(name), `undiscovered ${name}`);
              const data = await business(name, params, a);
              const page =
                Array.isArray(data?.items) && typeof data.total === "number";
              facts.push({
                toolName: name,
                phase: "read",
                observedAt: "2026-12-04T00:00:00Z",
                parametersHash: HASH,
                complete:
                  !page ||
                  (data.items.length >= data.total && (params.page ?? 1) === 1),
                ...(page
                  ? {
                      pagination: {
                        returned: data.items.length,
                        total: data.total,
                        page: params.page ?? 1,
                        pageSize: params.pageSize ?? null,
                      },
                    }
                  : {}),
              });
              return data;
            },
            propose: async (name, params) => {
              assert.ok(granted.has(name));
              await business(name, params, a);
              facts.push({
                toolName: name,
                phase: "prepare",
                observedAt: "2026-12-04T00:00:00Z",
                parametersHash: HASH,
                complete: true,
              });
              return { stepId: ITEM };
            },
          };
          const AsyncFunction = Object.getPrototypeOf(
            async function () {},
          ).constructor;
          const data = await new AsyncFunction("api", "input", a.code)(
            api,
            a.input ?? null,
          );
          const prepared = a.code.includes("api.propose");
          value = reply(
            data,
            a.requestId,
            prepared
              ? {
                  planId: PLAN,
                  version: 1,
                  hash: HASH,
                  expiresAt: current.document.expiresAt,
                  uri: `feronavi://code/plans/${PLAN}`,
                  preview: [
                    {
                      stepId: ITEM,
                      title: "Create task",
                      toolName: "workitem.create",
                    },
                  ],
                }
              : null,
          );
          value.facts = facts;
          value.execution.calls = facts.length;
          value.execution.incomplete = facts.some((fact) => !fact.complete);
        } else if (name === "code.commit") {
          assert.deepEqual(
            { ...a, requestId: "x" },
            {
              requestId: "x",
              planId: PLAN,
              hash: HASH,
              version: 1,
              userConfirmed: true,
            },
          );
          current = planState(commitStatus);
          value = reply({ planId: PLAN }, a.requestId, null, commitStatus);
          value.execution.incomplete = commitStatus !== "succeeded";
        } else throw Error(`Unexpected tool ${name}`);
        if (transformReply) value = await transformReply(value, name, a);
        result = {
          content: [{ type: "text", text: JSON.stringify(value) }],
          structuredContent: value,
        };
      }
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
    } catch (error) {
      res.statusCode = 500;
      res.end(JSON.stringify({ error: String(error) }));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(dir, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}/proxy`;
  return {
    url,
    dir,
    calls,
    env: {
      FERONAVI_URL: url,
      FERONAVI_TOKEN: "fero_PRIVATE_TOKEN",
      FERONAVI_CONFIG: join(dir, "config.json"),
    },
    setState(value) {
      current = value;
    },
  };
}
export async function invoke(
  args,
  fixture,
  { env = {}, tty = false, answer = "yes", onStderr } = {},
) {
  const stdin = new PassThrough();
  stdin.isTTY = tty;
  const stdout = new PassThrough(),
    stderr = new PassThrough();
  stderr.isTTY = tty;
  let out = "",
    err = "",
    answered = false;
  stdout.on("data", (chunk) => (out += chunk));
  stderr.on("data", (chunk) => {
    err += chunk;
    onStderr?.(err, stdin);
    if (tty && !answered && /yes/u.test(err)) {
      answered = true;
      setImmediate(() => {
        if (answer !== null) stdin.write(answer + "\n");
        stdin.end();
      });
    }
  });
  if (!tty) stdin.end();
  const code = await run([...args, "--json"], {
    env: { ...fixture.env, ...env },
    stdin,
    stdout,
    stderr,
  });
  return {
    code,
    out,
    err,
    data: out ? JSON.parse(out) : null,
    error: err.trim().startsWith('{"error":') ? JSON.parse(err) : null,
  };
}
