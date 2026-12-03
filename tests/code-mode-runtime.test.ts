// @vitest-environment node
import { expect, it } from "vitest";
import { createCodeQuickJsModule } from "../src/server/application/code-mode/sandbox-runtime.ts";

it("正式加载器使用64MiB硬上限WASM内存", async () => {
  const quickjs = await createCodeQuickJsModule();
  const memory = quickjs.getWasmMemory();
  expect(memory.buffer.byteLength).toBe(16 * 1024 * 1024);
  memory.grow(768);
  expect(memory.buffer.byteLength).toBe(64 * 1024 * 1024);
  expect(() => memory.grow(1)).toThrow(RangeError);
});
