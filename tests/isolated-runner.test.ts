// @vitest-environment node
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  stages: [] as string[],
  childEnv: undefined as NodeJS.ProcessEnv | undefined,
  exitAfterMs: 0,
}));
vi.mock("./support/isolated-database.ts", () => ({
  repositoryRoot: process.cwd(),
  createIsolatedDatabase: async () => {
    state.stages.push("create");
    return {
      name: "feronavi_test_fixture", url: "postgres://fixture/feronavi_test_fixture", directory: "/tmp/runner-fixture",
      env: { BASE: "http://127.0.0.1:39991", FERONAVI_TEST_DATABASE: "feronavi_test_fixture" },
      cleanup: async () => { state.stages.push("cleanup"); },
    };
  },
  prepareDatabase: async () => { state.stages.push("prepare"); },
  runNode: async () => { throw new Error("安装及服务端空库入口不应预建浏览器账号"); },
}));
vi.mock("./support/isolated-app.ts", () => ({
  startIsolatedApp: async () => {
    state.stages.push("start");
    return {
      baseURL: "http://127.0.0.1:39992", env: { BASE: "http://127.0.0.1:39992", FERONAVI_TEST_SERVER_PID: "fixture" },
      stop: async () => { state.stages.push("stop"); },
    };
  },
}));
vi.mock("postgres", () => ({ default: () => { throw new Error("本测试不能连接数据库"); } }));
vi.mock("node:child_process", () => ({
  spawn: (_command: string, _args: string[], options: { env: NodeJS.ProcessEnv }) => {
    state.stages.push("child");
    state.childEnv = options.env;
    const child = new EventEmitter();
    setTimeout(() => child.emit("exit", 0), state.exitAfterMs);
    return child;
  },
}));

let originalArgv: string[];
let originalExitCode: typeof process.exitCode;
beforeEach(() => {
  originalArgv = process.argv;
  originalExitCode = process.exitCode;
  state.stages = [];
  state.childEnv = undefined;
  state.exitAfterMs = 0;
  vi.resetModules();
  vi.useFakeTimers();
});
afterEach(() => {
  process.argv = originalArgv;
  process.exitCode = originalExitCode;
  vi.useRealTimers();
});

async function runFixture(args: string[], elapsedMs = 1) {
  process.argv = [process.execPath, "scripts/run-isolated-test.ts", ...args];
  const running = import("../scripts/run-isolated-test.ts");
  await vi.waitFor(() => expect(state.stages).toContain("child"));
  await vi.advanceTimersByTimeAsync(elapsedMs);
  await running;
}

it.each(["accept-install-e2e.mjs", "accept-setup-wizard.mjs"])("--empty %s 启动真实空库页面服务并传递其 BASE", async (target) => {
  await runFixture(["--empty", `scripts/${target}`]);
  expect(state.stages).toEqual(["create", "start", "child", "stop", "cleanup"]);
  expect(state.childEnv?.BASE).toBe("http://127.0.0.1:39992");
  expect(process.exitCode).toBe(0);
});

it("--empty e2e-setup.ts 只准备 schema 和内置种子，交由服务端套件自行启动", async () => {
  await runFixture(["--empty", "scripts/e2e-setup.ts"]);
  expect(state.stages).toEqual(["create", "prepare", "child", "cleanup"]);
  expect(state.childEnv?.FERONAVI_TEST_SERVER_PID).toBeUndefined();
  expect(process.exitCode).toBe(0);
});

it("其它 --empty accept 脚本不会被安装入口例外自动启动", async () => {
  await runFixture(["--empty", "scripts/accept-action-errors.mjs"]);
  expect(state.stages).toEqual(["create", "prepare", "child", "cleanup"]);
});

it("多阶段备份总验收运行超过十分钟仍能正常完成", async () => {
  state.exitAfterMs = 610_000;
  await runFixture(["scripts/e2e-system-backup.ts"], 610_000);
  expect(process.exitCode).toBe(0);
  expect(state.stages).toEqual(["create", "prepare", "child", "cleanup"]);
});

it("多阶段备份总验收超过三十分钟仍会取消", async () => {
  state.exitAfterMs = 1_810_000;
  await runFixture(["scripts/e2e-system-backup.ts"], 1_810_000);
  expect(process.exitCode).toBe(130);
});

it("普通服务端套件仍在十分钟取消", async () => {
  state.exitAfterMs = 610_000;
  await runFixture(["--empty", "scripts/e2e-setup.ts"], 610_000);
  expect(process.exitCode).toBe(130);
});
