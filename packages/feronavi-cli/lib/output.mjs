export function safeText(text) {
  return String(text).replace(
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}
export function writeResult(stdout, value, json) {
  stdout.write(
    (json ? JSON.stringify(value) : safeText(JSON.stringify(value, null, 2))) +
      "\n",
  );
}
export function writeError(stderr, error, json, secrets = []) {
  const value = {
    error: {
      code: error.code ?? "INTERNAL",
      message: error.message,
      ...(error.requestId ? { requestId: error.requestId } : {}),
    },
  };
  let text = json
    ? JSON.stringify(value)
    : safeText(
        `${value.error.code}: ${value.error.message}${error.requestId ? ` (requestId: ${error.requestId})` : ""}`,
      );
  for (const secret of secrets)
    if (secret) text = text.split(secret).join("[REDACTED]");
  stderr.write(text + "\n");
}
