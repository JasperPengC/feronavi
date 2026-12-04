// @vitest-environment node
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import csrf from "@fastify/csrf-protection";

const fake = vi.hoisted(() => ({
  pending: new Set<string>(),
  completed: [] as string[],
  sessions: [] as string[],
  rejectExchange: false,
}));
// 隔离数据库与 IdP；浏览器 Cookie 与路由校验仍运行真实 Fastify 实现。
vi.mock("../src/server/services/compliance.service.ts", () => ({}));
vi.mock("../src/server/services/sso.service.ts", () => ({
  startLogin: async () => {
    const state = randomBytes(24).toString("base64url");
    fake.pending.add(state);
    return { authorizationUrl: `https://identity.example.test/authorize?state=${state}&nonce=oidc-nonce&code_challenge=pkce-challenge&code_challenge_method=S256`, state, expiresInSec: 600 };
  },
  completeLogin: async ({ state }: { state: string }) => {
    fake.completed.push(state);
    if (!fake.pending.delete(state) || fake.rejectExchange) throw new Error("登录状态无效或兑换失败");
    return { memberId: "member", created: false, linked: false };
  },
}));
vi.mock("../src/server/auth/session.ts", () => ({
  SESSION_COOKIE: "feronavi_session",
  createSession: async ({ memberId }: { memberId: string }) => {
    fake.sessions.push(memberId);
    return { token: "valid-session-token", expiresAt: new Date(Date.now() + 60000) };
  },
}));
import { registerComplianceRoutes } from "../src/server/routes/compliance.ts";

const apps: ReturnType<typeof Fastify>[] = [];
const callbackPath = "/api/v1/auth/sso/callback";
beforeEach(() => { fake.pending.clear(); fake.completed = []; fake.sessions = []; fake.rejectExchange = false; });
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.close())); vi.unstubAllEnvs(); });
async function appWithSso() {
  const app = Fastify(); apps.push(app);
  await app.register(cookie); await app.register(csrf);
  await registerComplianceRoutes(app);
  return app;
}
async function start(app: Awaited<ReturnType<typeof appWithSso>>) {
  const response = await app.inject({ method: "POST", url: "/api/v1/auth/sso/11111111-1111-4111-8111-111111111111/start", payload: { redirectUri: `https://app.example.test${callbackPath}` } });
  expect(response.statusCode).toBe(200);
  return { response, state: response.json<{ state: string }>().state };
}
function browserCookies(response: Awaited<ReturnType<ReturnType<typeof Fastify>["inject"]>>): Record<string, string> {
  return Object.fromEntries(response.cookies.map(c => [c.name, c.value]));
}

it("匿名发起 SSO 时为随机 state 设置只在回调使用的 HttpOnly/Lax Cookie", async () => {
  const app = await appWithSso();
  const { response, state } = await start(app);
  const binding = response.cookies.find(c => c.value === state);
  expect(binding).toMatchObject({ httpOnly: true, sameSite: "Lax", path: callbackPath });
  expect(Number(binding?.maxAge)).toBe(600);
  const authUrl = new URL(response.json<{ authorizationUrl: string }>().authorizationUrl);
  expect(authUrl.searchParams.get("nonce")).toBe("oidc-nonce");
  expect(authUrl.searchParams.get("code_challenge")).toBe("pkce-challenge");
});

it("生产环境的浏览器绑定 Cookie 必须启用 Secure", async () => {
  vi.stubEnv("NODE_ENV", "production");
  const app = await appWithSso();
  const { response, state } = await start(app);
  expect(response.cookies.find(c => c.value === state)?.secure).toBe(true);
});

it("有效服务端 state 没有发起浏览器 Cookie 时不能兑换授权码或创建会话", async () => {
  const app = await appWithSso(); const { state } = await start(app);
  const response = await app.inject({ url: `${callbackPath}?code=valid-code&state=${state}` });
  expect(response.statusCode).toBe(302);
  expect(response.headers.location).toBe("/login?sso_error=1");
  expect(fake.completed).toEqual([]);
  expect(fake.sessions).toEqual([]);
  expect(response.cookies.some(c => c.name === "feronavi_session")).toBe(false);
});

it("别的浏览器握手 Cookie 不能完成当前 state 的登录", async () => {
  const app = await appWithSso();
  const first = await start(app); const second = await start(app);
  const response = await app.inject({ url: `${callbackPath}?code=valid-code&state=${first.state}`, cookies: browserCookies(second.response) });
  expect(response.headers.location).toBe("/login?sso_error=1");
  expect(fake.completed).toEqual([]);
  expect(fake.sessions).toEqual([]);
});

it("篡改绑定 Cookie 的值后禁止会话创建并清理该 Cookie", async () => {
  const app = await appWithSso(); const { response: started, state } = await start(app);
  const cookies = browserCookies(started);
  const name = Object.keys(cookies)[0];
  expect(name).toBeDefined();
  cookies[name!] = "tampered-state";
  const response = await app.inject({ url: `${callbackPath}?code=valid-code&state=${state}`, cookies });
  expect(response.headers.location).toBe("/login?sso_error=1");
  expect(fake.sessions).toEqual([]);
  expect(response.cookies.find(c => c.name === name)).toMatchObject({ value: "", path: callbackPath });
});

it("发起浏览器正常回调时创建会话并删除一次性握手 Cookie", async () => {
  const app = await appWithSso(); const { response: started, state } = await start(app);
  const response = await app.inject({ url: `${callbackPath}?code=valid-code&state=${state}`, cookies: browserCookies(started) });
  expect(response.statusCode).toBe(302);
  expect(response.headers.location).toBe("/");
  expect(fake.sessions).toEqual(["member"]);
  expect(response.cookies.find(c => c.name === "feronavi_session")).toMatchObject({ value: "valid-session-token", httpOnly: true });
  const name = started.cookies[0]?.name;
  expect(name).toBeDefined();
  expect(response.cookies.find(c => c.name === name)).toMatchObject({ value: "", path: callbackPath });
  const replay = await app.inject({ url: `${callbackPath}?code=valid-code&state=${state}`, cookies: browserCookies(started) });
  expect(replay.headers.location).toBe("/login?sso_error=1");
  expect(fake.sessions).toEqual(["member"]);
});

it("同一浏览器多个标签页握手互不覆盖，可按任意顺序回调", async () => {
  const app = await appWithSso();
  const first = await start(app); const second = await start(app);
  const cookies = { ...browserCookies(first.response), ...browserCookies(second.response) };
  expect(Object.keys(cookies)).toHaveLength(2);
  for (const pending of [second, first]) {
    const response = await app.inject({ url: `${callbackPath}?code=valid-code&state=${pending.state}`, cookies });
    expect(response.headers.location).toBe("/");
    const cleared = response.cookies.filter(c => c.value === "").map(c => c.name);
    expect(cleared).toContain(pending.response.cookies[0]?.name);
    for (const name of cleared) delete cookies[name];
  }
  expect(fake.sessions).toEqual(["member", "member"]);
});

it("授权码兑换失败仍清理当前浏览器握手且不创建会话", async () => {
  const app = await appWithSso(); const { response: started, state } = await start(app);
  fake.rejectExchange = true;
  const response = await app.inject({ url: `${callbackPath}?code=invalid-code&state=${state}`, cookies: browserCookies(started) });
  expect(response.headers.location).toBe("/login?sso_error=1");
  expect(fake.sessions).toEqual([]);
  expect(started.cookies[0]?.name).toBeDefined();
  expect(response.cookies.find(c => c.name === started.cookies[0]?.name)).toMatchObject({ value: "", path: callbackPath });
});

it("带 state 但缺少 code 的坏回调保持 400 并清理对应握手 Cookie", async () => {
  const app = await appWithSso(); const { response: started, state } = await start(app);
  const response = await app.inject({ url: `${callbackPath}?state=${state}`, cookies: browserCookies(started) });
  expect(response.statusCode).toBe(400);
  expect(fake.sessions).toEqual([]);
  expect(started.cookies[0]?.name).toBeDefined();
  expect(response.cookies.find(c => c.name === started.cookies[0]?.name)).toMatchObject({ value: "", path: callbackPath });
});
