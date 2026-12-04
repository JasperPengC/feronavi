import "./_env.ts";
/**
 * MCP npx 桥验收：真实令牌 + 默认 Code Mode，发现身份契约后经 code.execute 鉴权读取。
 */
import { chromium } from "playwright";
import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
const BASE = process.env.BASE;
const checks = [];
const check = (n, p, d = "") => { checks.push(p); console.log(`  ${p ? "✓" : "✗"} ${n}${d ? "  " + d : ""}`); };
const browser = await chromium.launch({ channel: "chrome" });
const ctx = await browser.newContext();
const page = await ctx.newPage();
let tokenId = null;
let mcp = null;
try {
  await page.goto(`${BASE}/login`); await page.waitForTimeout(400);
  await page.evaluate(async () => { await fetch("/api/v1/auth/login", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "demo", password: "demo-password-12345" }) }); });
  const created = await page.evaluate(async () => {
    const csrf = decodeURIComponent((document.cookie.match(/(?:^|;\s*)csrf_token=([^;]*)/) || [])[1] || "");
    const r = await fetch("/api/v1/tokens", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify({ name: `npx mcp ${Date.now()}`, tier: "READ_ONLY" }) });
    return { status: r.status, body: await r.json() };
  });
  tokenId = created.body?.row?.id ?? null;
  check("创建只读 MCP 令牌", created.status === 201 && !!created.body.token, String(created.status));

  const bridgeEnv = Object.fromEntries(Object.entries({ ...process.env, FERONAVI_URL: BASE, FERONAVI_TOKEN: created.body.token }).filter(([, value]) => typeof value === "string"));
  delete bridgeEnv.FERONAVI_MODE;
  delete bridgeEnv.FERONAVI_ENDPOINT;
  mcp = new Client({ name: "acceptance", version: "1" });
  await mcp.connect(new StdioClientTransport({ command: process.execPath, args: ["packages/feronavi-mcp/bin/feronavi-mcp.mjs"], env: bridgeEnv }), { timeout: 30_000 });
  const serverInfo = mcp.getServerVersion();
  check("initialize 成功且支持 Code Mode v1", serverInfo?.name === "feronavi-code" && mcp.getServerCapabilities()?.experimental?.feronaviCodeMode?.version === 1, JSON.stringify(serverInfo ?? {}));
  const names = (await mcp.listTools({}, { timeout: 30_000 })).tools.map(tool => tool.name);
  check("默认 Code Mode 返回三个协议工具", JSON.stringify(names) === JSON.stringify(["code.search", "code.execute", "code.commit"]), JSON.stringify(names));
  const contract = await mcp.callTool({ name: "code.search", arguments: { names: ["whoami"] } }, undefined, { timeout: 30_000 });
  check("可发现 whoami 精确契约", contract.isError !== true && JSON.stringify(contract.structuredContent ?? contract.content).includes("whoami"));
  const identity = await mcp.callTool({ name: "code.execute", arguments: { requestId: randomUUID(), code: 'const identity=await api.call("whoami",{});return {username:identity.member.username,memberId:identity.member.id};' } }, undefined, { timeout: 30_000 });
  const reply = identity.structuredContent ?? JSON.parse(identity.content?.[0]?.text ?? "null");
  check("whoami 经 Code Mode 服务端鉴权成功", identity.isError !== true && reply?.result?.username === "demo" && !!reply?.result?.memberId && reply?.execution?.incomplete === false && reply?.facts?.some(fact => fact.toolName === "whoami" && fact.complete === true), JSON.stringify(reply));
} catch (e) { console.error("  ❌", e); checks.push(false); }
finally {
  await mcp?.close();
  if (tokenId) await page.evaluate(async (id) => { const csrf = decodeURIComponent((document.cookie.match(/(?:^|;\s*)csrf_token=([^;]*)/) || [])[1] || ""); await fetch(`/api/v1/tokens/${id}`, { method: "DELETE", credentials: "same-origin", headers: { "x-csrf-token": csrf } }); }, tokenId).catch(() => {});
  await ctx.close(); await browser.close();
}
const ok = checks.filter(Boolean).length;
console.log(`\n  MCP npx 验收 ${ok}/${checks.length}`);
process.exit(ok === checks.length ? 0 : 1);
