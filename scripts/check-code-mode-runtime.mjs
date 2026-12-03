/** Checks the compiled Worker and production dependency asset resolution. */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import assert from "node:assert/strict";
const output = resolve(process.argv[2] ?? "dist-server");
const { createCodeQuickJsModule } = await import(pathToFileURL(`${output}/server/application/code-mode/sandbox-runtime.js`).href);
const quickjs = await createCodeQuickJsModule();
const memory = quickjs.getWasmMemory();
memory.grow(768);
assert.equal(memory.buffer.byteLength, 67108864);
assert.throws(() => memory.grow(1), RangeError);
const { runCodeSandbox } = await import(pathToFileURL(`${output}/server/application/code-mode/sandbox.js`).href);
const reply = await runCodeSandbox({
  code: 'const rows=await api.call("fixture",{}); return rows.filter(row=>row.active).length;', input: null,
  call: async () => [{ active: true }, { active: false }],
  propose: async () => { throw Error("Unexpected proposal"); },
});
assert.equal(reply.result, 1);
console.log(JSON.stringify({ compiledWorker: "passed", asyncBridge: "passed", wasmMaximumBytes: 67108864 }));
