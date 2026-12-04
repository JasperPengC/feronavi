#!/usr/bin/env node
import { run } from "../lib/cli.mjs";
const controller = new AbortController();
const interrupt = () => controller.abort();
process.once("SIGINT", interrupt);
try {
  process.exitCode = await run(process.argv.slice(2), {
    signal: controller.signal,
  });
} finally {
  process.removeListener("SIGINT", interrupt);
}
