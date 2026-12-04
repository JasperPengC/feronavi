import { parseArgs, HELP } from "./args.mjs";
import { loadConfig, resolveConfig, logout } from "./config.mjs";
import { writeResult, writeError } from "./output.mjs";
import { CliError } from "./errors.mjs";
import { Client } from "./client.mjs";
import { dispatch, prepareFiles } from "./commands.mjs";
import { readToken } from "./input.mjs";
export async function run(
  argv,
  {
    env = process.env,
    stdin = process.stdin,
    stdout = process.stdout,
    stderr = process.stderr,
    signal,
  } = {},
) {
  let parsed, config;
  try {
    parsed = parseArgs(argv);
    if (parsed.options.help) {
      stdout.write(HELP);
      return 0;
    }
    if (parsed.options.version === true) {
      stdout.write("0.1.0\n");
      return 0;
    }
    if (parsed.command === "auth logout") {
      await logout(env);
      writeResult(
        stdout,
        {
          data: {
            loggedOut: true,
            message: "已删除本地凭据；服务端令牌仍须另行撤销",
          },
          execution: null,
          facts: [],
          plan: null,
        },
        parsed.options.json,
      );
      return 0;
    }
    await prepareFiles(parsed);
    if (parsed.options["token-stdin"])
      parsed.options.token = await readToken(stdin, signal);
    config = resolveConfig(parsed.options, env, await loadConfig(env));
    const result = await dispatch(parsed, config, new Client(config, signal), {
      env,
      stdin,
      stderr,
    });
    writeResult(stdout, result.value, parsed.options.json);
    return result.exitCode;
  } catch (error) {
    const safe =
      error instanceof CliError
        ? error
        : new CliError("INTERNAL", "CLI 处理失败", 4);
    writeError(stderr, safe, parsed?.options.json ?? argv.includes("--json"), [
      config?.token,
      env.FERONAVI_TOKEN,
    ]);
    return safe.exitCode;
  }
}
