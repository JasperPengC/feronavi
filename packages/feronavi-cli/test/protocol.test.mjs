import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fixture, invoke, reply, PROJECT } from "./helpers.mjs";
test("HTTP handshakes then discovers exact contract, preserving proxy path", async (t) => {
  const f = await fixture(t, {
    business: async (name, params) => {
      assert.equal(name, "project.list");
      assert.deepEqual(params, { page: 2, pageSize: 7 });
      return { items: [{ id: PROJECT }], total: 1 };
    },
  });
  const r = await invoke(
    ["project", "list", "--page", "2", "--page-size", "7"],
    f,
  );
  assert.equal(r.code, 0);
  assert.deepEqual(r.data.data, { items: [{ id: PROJECT }], total: 1 });
  assert.equal(r.data.plan, null);
  assert.deepEqual(
    f.calls.map((c) => c.message.method),
    ["initialize", "notifications/initialized", "tools/call", "tools/call"],
  );
  assert.ok(f.calls.every((c) => c.url === "/proxy/api/v1/mcp/code"));
});
test("explicit URL replaces conflicting environment address source", async (t) => {
  const f = await fixture(t);
  const r = await invoke(["project", "list", "--url", f.url], f, {
    env: { FERONAVI_ENDPOINT: "http://127.0.0.1:1/wrong" },
  });
  assert.equal(r.code, 0);
});
test("explicit endpoint preserves complete custom path", async (t) => {
  const f = await fixture(t);
  const r = await invoke(
    ["project", "list", "--endpoint", f.url + "/custom"],
    f,
  );
  assert.equal(r.code, 0);
  assert.ok(f.calls.every((c) => c.url === "/proxy/custom"));
});
test("SSE ignores notifications and unmatched responses, CRLF multiline supported", async (t) => {
  const f = await fixture(t, {
    protocol: async (req, res, m) => {
      if (m?.method !== "tools/call" || m.params.name !== "code.execute")
        return false;
      const value = {
        jsonrpc: "2.0",
        id: m.id,
        result: {
          structuredContent: reply(
            { items: [], total: 0 },
            m.params.arguments.requestId,
          ),
        },
      };
      res.setHeader("content-type", "text/event-stream");
      res.end(
        `: keepalive\r\n\r\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress" })}\r\n\r\ndata: ${JSON.stringify({ ...value, id: "wrong" })}\r\n\r\ndata: ${JSON.stringify(value).slice(0, JSON.stringify(value).indexOf(",") + 1)}\r\ndata: ${JSON.stringify(value).slice(JSON.stringify(value).indexOf(",") + 1)}\r\n\r\n`,
      );
      return true;
    },
  });
  const r = await invoke(["project", "list"], f);
  assert.equal(r.code, 0);
  assert.equal(r.data.data.total, 0);
});
for (const mode of [
  "wrong-id",
  "bad-version",
  "malformed",
  "401",
  "403",
  "redirect",
  "oversize",
  "timeout",
])
  test(`protocol safely rejects ${mode}`, async (t) => {
    const f = await fixture(t, {
      protocol: async (req, res, m) => {
        if (m?.method !== "initialize") return false;
        if (mode === "timeout") {
          setTimeout(() => res.end("{}"), 80);
          return true;
        }
        if (mode === "401" || mode === "403") {
          res.statusCode = Number(mode);
          res.end("fero_PRIVATE_TOKEN upstream secret");
          return true;
        }
        if (mode === "redirect") {
          res.writeHead(302, { location: "/redirect" });
          res.end();
          return true;
        }
        if (mode === "oversize") {
          res.setHeader("content-length", 3 * 1024 * 1024);
          res.end("x");
          return true;
        }
        if (mode === "malformed") {
          res.end("fero_PRIVATE_TOKEN");
          return true;
        }
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: mode === "wrong-id" ? "wrong" : m.id,
            result: {
              capabilities: {
                experimental: { feronaviCodeMode: { version: 2 } },
              },
            },
          }),
        );
        return true;
      },
    });
    const r = await invoke(
      ["project", "list", "--timeout", mode === "timeout" ? "10" : "1000"],
      f,
    );
    assert.equal(r.code, ["401", "403"].includes(mode) ? 3 : 4);
    assert.equal(r.out, "");
    assert.doesNotMatch(r.err, /fero_PRIVATE_TOKEN|upstream secret/u);
    assert.equal(f.calls.length, 1);
  });
test("failed code request retains recovery ID and safe service code", async (t) => {
  const f = await fixture(t, {
    protocol: async (req, res, m) => {
      if (m?.params?.name !== "code.execute") return false;
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: m.id,
          result: {
            isError: true,
            structuredContent: {
              error: {
                code: "VERSION_CONFLICT",
                message: "fero_PRIVATE_TOKEN secret",
              },
            },
          },
        }),
      );
      return true;
    },
  });
  const r = await invoke(["project", "list", "--request-id", "invalid"], f);
  assert.equal(r.code, 2);
  const s = await invoke(["project", "list"], f);
  assert.equal(s.code, 1);
  assert.equal(s.error.error.code, "VERSION_CONFLICT");
  assert.ok(s.error.error.requestId);
  assert.doesNotMatch(s.err, /fero_PRIVATE_TOKEN/u);
});
test("safe sandbox service error codes remain available for recovery", async (t) => {
  const f = await fixture(t, {
    protocol: async (req, res, m) => {
      if (m?.params?.name !== "code.execute") return false;
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: m.id,
          result: {
            isError: true,
            structuredContent: {
              error: { code: "SANDBOX_TYPE_ERROR", message: "private source" },
            },
          },
        }),
      );
      return true;
    },
  });
  const r = await invoke(["project", "list"], f);
  assert.equal(r.code, 1);
  assert.equal(r.error.error.code, "SANDBOX_TYPE_ERROR");
  assert.ok(r.error.error.requestId);
});
test("response streaming limit applies without content-length", async (t) => {
  const f = await fixture(t, {
    protocol: async (req, res, m) => {
      if (m?.method !== "initialize") return false;
      res.setHeader("content-type", "application/json");
      res.write("x".repeat(1024 * 1024));
      res.end("x".repeat(1024 * 1024 + 1));
      return true;
    },
  });
  const r = await invoke(["project", "list"], f);
  assert.equal(r.code, 4);
  assert.equal(r.error.error.code, "RESPONSE_LIMIT");
});
test("aborting the active request exits 130 with recovery ID", async (t) => {
  const { run } = await import("../lib/cli.mjs");
  const { PassThrough } = await import("node:stream");
  const controller = new AbortController();
  const f = await fixture(t, {
    protocol: async (req, res, m) => {
      if (m?.params?.name !== "code.execute") return false;
      controller.abort();
      return true;
    },
  });
  const stdout = new PassThrough(),
    stderr = new PassThrough(),
    stdin = new PassThrough();
  stdin.end();
  let err = "";
  stderr.on("data", (chunk) => (err += chunk));
  const code = await run(["project", "list", "--json"], {
    env: f.env,
    stdin,
    stdout,
    stderr,
    signal: controller.signal,
  });
  assert.equal(code, 130);
  assert.equal(JSON.parse(err).error.code, "CANCELLED");
  assert.ok(JSON.parse(err).error.requestId);
});
test("auth login accepts environment address and token before saving project", async (t) => {
  const f = await fixture(t);
  const r = await invoke(["auth", "login", "--project", PROJECT], f);
  assert.equal(r.code, 0);
  assert.equal(
    JSON.parse(await readFile(f.env.FERONAVI_CONFIG, "utf8")).project,
    PROJECT,
  );
});
for (const [status, code] of [
  [404, "NOT_FOUND"],
  [429, "RATE_LIMITED"],
])
  test(`cancel preserves safe ${code} for HTTP ${status}`, async (t) => {
    const f = await fixture(t, {
      protocol: async (req, res) => {
        if (!req.url.endsWith("/cancel")) return false;
        res.statusCode = status;
        res.end(
          JSON.stringify({
            code,
            message: "fero_PRIVATE_TOKEN untrusted body",
          }),
        );
        return true;
      },
    });
    const r = await invoke(["code", "cancel", "existing"], f);
    assert.equal(r.code, 1);
    assert.equal(r.error.error.code, code);
    assert.equal(r.error.error.requestId, "existing");
    assert.doesNotMatch(r.err, /fero_PRIVATE_TOKEN|untrusted body/u);
  });
test("cancel retains hidden NOT_FOUND business code over HTTP 403", async (t) => {
  const f = await fixture(t, {
    protocol: async (req, res) => {
      if (!req.url.endsWith("/cancel")) return false;
      res.statusCode = 403;
      res.end(JSON.stringify({ code: "NOT_FOUND", message: "hidden object" }));
      return true;
    },
  });
  const r = await invoke(["code", "cancel", "existing"], f);
  assert.equal(r.code, 1);
  assert.equal(r.error.error.code, "NOT_FOUND");
});
test("binary SIGINT exits 130 and supplies safe cancellation diagnostics", async (t) => {
  const { spawn } = await import("node:child_process");
  let child;
  const f = await fixture(t, {
    protocol: async (req, res, m) => {
      if (m?.params?.name !== "code.execute") return false;
      setImmediate(() => child.kill("SIGINT"));
      return true;
    },
  });
  child = spawn(
    process.execPath,
    [
      new URL("../bin/feronavi.mjs", import.meta.url).pathname,
      "project",
      "list",
      "--json",
    ],
    { env: { ...process.env, ...f.env }, stdio: ["ignore", "pipe", "pipe"] },
  );
  let err = "";
  child.stderr.on("data", (chunk) => (err += chunk));
  const [code, signal] = await new Promise((resolve) =>
    child.once("exit", (code, signal) => resolve([code, signal])),
  );
  assert.equal(code, 130);
  assert.equal(signal, null);
  assert.equal(JSON.parse(err).error.code, "CANCELLED");
  assert.ok(JSON.parse(err).error.requestId);
});
test("token stdin uses explicit input without exposing credentials", async (t) => {
  const { run } = await import("../lib/cli.mjs");
  const { PassThrough } = await import("node:stream");
  const f = await fixture(t);
  const stdin = new PassThrough(),
    stdout = new PassThrough(),
    stderr = new PassThrough();
  stdin.end("fero_PRIVATE_TOKEN\n");
  let out = "",
    err = "";
  stdout.on("data", (chunk) => (out += chunk));
  stderr.on("data", (chunk) => (err += chunk));
  const code = await run(["auth", "login", "--token-stdin", "--json"], {
    env: { ...f.env, FERONAVI_TOKEN: "incorrect" },
    stdin,
    stdout,
    stderr,
  });
  assert.equal(code, 0);
  assert.equal(err, "");
  assert.doesNotMatch(out, /fero_PRIVATE_TOKEN/u);
});
test("token stdin interruption exits 130 before credentials or network are used", async (t) => {
  const { run } = await import("../lib/cli.mjs");
  const { PassThrough } = await import("node:stream");
  const f = await fixture(t),
    controller = new AbortController();
  const stdin = new PassThrough(),
    stdout = new PassThrough(),
    stderr = new PassThrough();
  let err = "";
  stderr.on("data", (chunk) => (err += chunk));
  setImmediate(() => {
    controller.abort();
    stdin.end();
  });
  const code = await run(["auth", "login", "--token-stdin", "--json"], {
    env: f.env,
    stdin,
    stdout,
    stderr,
    signal: controller.signal,
  });
  assert.equal(code, 130);
  assert.equal(JSON.parse(err).error.code, "CANCELLED");
  assert.equal(f.calls.length, 0);
});
