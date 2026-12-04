import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const bin = new URL("../bin/feronavi.mjs", import.meta.url);
const env = {
  ...process.env,
  FERONAVI_CONFIG: join(
    mkdtempSync(join(tmpdir(), "feronavi-cli-")),
    "config.json",
  ),
  FERONAVI_TOKEN: "",
  FERONAVI_URL: "",
  FERONAVI_ENDPOINT: "",
};
const invoke = (args) =>
  spawnSync(process.execPath, [bin.pathname, ...args], {
    env,
    encoding: "utf8",
  });
test("installed command provides help without credentials", () => {
  const result = invoke(["--help"]);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /feronavi/iu);
  assert.equal(result.stderr, "");
});
test("version reports standalone package version", () => {
  const result = invoke(["--version"]);
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), "0.1.0");
});
for (const args of [
  ["project", "list", "--unknown", "SECRET", "--json"],
  ["project", "list", "--page", "1", "--page", "2", "--json"],
  ["project", "list", "--token", "--json"],
  ["project", "unknown", "SECRET", "--json"],
  [
    "work-item",
    "update",
    "00000000-0000-4000-8000-000000000001",
    "--expected-version",
    "1",
    "--json",
  ],
  [
    "work-item",
    "update",
    "00000000-0000-4000-8000-000000000001",
    "--expected-version",
    "1",
    "--assignee",
    "SECRET",
    "--json",
  ],
  [
    "plan",
    "commit",
    "00000000-0000-4000-8000-000000000001",
    "--hash",
    "a".repeat(64),
    "--version",
    "1",
    "--yes",
    "--json",
  ],
  ["project", "list", "--timeout", "0", "--json"],
])
  test(`invalid arguments rejected safely: ${args.slice(0, 2).join(" ")}`, () => {
    const result = invoke(args);
    assert.equal(result.status, 2);
    assert.equal(result.stdout, "");
    assert.equal(JSON.parse(result.stderr).error.code, "ARGUMENT_ERROR");
    assert.doesNotMatch(result.stderr, /SECRET/u);
  });
test("missing local configuration exits 2 without a stack", () => {
  const result = invoke(["project", "list", "--json"]);
  assert.equal(result.status, 2);
  assert.equal(JSON.parse(result.stderr).error.code, "CONFIG_ERROR");
  assert.doesNotMatch(result.stderr, /\bat .*\.mjs/u);
});

test("global version option also works with a business command", () => {
  const r = invoke(["project", "list", "--version"]);
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trim(), "0.1.0");
});
test("invalid calendar date is a local argument error", () => {
  const r = invoke([
    "work-item",
    "create",
    "--project",
    "00000000-0000-4000-8000-000000000001",
    "--title",
    "x",
    "--due-date",
    "2026-99-99",
    "--json",
  ]);
  assert.equal(r.status, 2);
  assert.equal(JSON.parse(r.stderr).error.code, "ARGUMENT_ERROR");
});
