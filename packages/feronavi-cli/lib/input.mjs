import { StringDecoder } from "node:string_decoder";
import { CliError } from "./errors.mjs";
export function readToken(stdin, signal) {
  return new Promise((resolve, reject) => {
    const decoder = new StringDecoder("utf8");
    let token = "",
      bytes = 0,
      done = false;
    const finish = (error) => {
      if (done) return;
      done = true;
      stdin.removeListener("data", data);
      stdin.removeListener("end", end);
      stdin.removeListener("error", failed);
      signal?.removeEventListener("abort", interrupted);
      stdin.pause();
      if (error) reject(error);
      else resolve((token + decoder.end()).trim());
    };
    const data = (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.byteLength;
      if (bytes > 8192)
        finish(new CliError("ARGUMENT_ERROR", "令牌输入超限", 2));
      else token += decoder.write(buffer);
    };
    const end = () => finish();
    const failed = () =>
      finish(new CliError("ARGUMENT_ERROR", "令牌输入无法读取", 2));
    const interrupted = () =>
      finish(new CliError("CANCELLED", "令牌输入已中断", 130));
    stdin.on("data", data);
    stdin.once("end", end);
    stdin.once("error", failed);
    signal?.addEventListener("abort", interrupted, { once: true });
    if (signal?.aborted) interrupted();
    else if (stdin.readableEnded) end();
  });
}
