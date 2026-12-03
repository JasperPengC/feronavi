import { newQuickJSWASMModuleFromVariant, newVariant } from "quickjs-emscripten-core";
import variant from "@jitl/quickjs-wasmfile-release-sync";
import { CODE_LIMITS } from "./limits.ts";

export async function createCodeQuickJsModule() {
  const memory = new WebAssembly.Memory({ initial: 256, maximum: CODE_LIMITS.wasmBytes / 65536 });
  const quickjs = await newQuickJSWASMModuleFromVariant(newVariant(variant, { wasmMemory: memory }));
  if (quickjs.getWasmMemory() !== memory) throw new Error("WASM_MEMORY_NOT_BOUND");
  return quickjs;
}
