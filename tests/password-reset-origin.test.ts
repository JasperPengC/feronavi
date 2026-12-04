// @vitest-environment node
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import Fastify from "fastify";
import cookie from "@fastify/cookie";
import csrf from "@fastify/csrf-protection";

const fake = vi.hoisted(() => ({
  settings: new Map<string, unknown>(),
  member: { id: "member", username: "member", status: "ACTIVE", email: "member@example.test" } as { id: string; username: string; status: string; email: string } | null,
  lookups: [] as string[],
  issued: [] as string[],
  queued: [] as Array<{ kind: string; payload: { to: string; subject: string; text: string } }>,
}));
// 配置、令牌持久化与邮件队列替身隔离外部资源；路由与邮件模板使用真实实现。
vi.mock("../src/server/services/setting.service.ts", () => ({ getSettingRaw: async (key: string) => fake.settings.get(key) ?? null }));
vi.mock("../src/server/services/password-reset.service.ts", () => ({
  findMemberByUserOrEmail: async (identifier: string) => { fake.lookups.push(identifier); return fake.member; },
  issueResetToken: async ({ memberId }: { memberId: string }) => { fake.issued.push(memberId); return { token: "reset-token", expiresAt: new Date(Date.now() + 900000) }; },
}));
vi.mock("../src/server/services/job.service.ts", () => ({ enqueue: async (job: typeof fake.queued[number]) => { fake.queued.push(job); return { id: "job" }; } }));
vi.mock("../src/server/auth/actor-loader.ts", () => ({ loadActor: async () => null }));
vi.mock("../src/server/auth/session.ts", () => ({ SESSION_COOKIE: "feronavi_session", verifySession: async () => null, revokeAllSessions: async () => 0, revokeSessionById: async () => false, listSessions: async () => [] }));
vi.mock("../src/server/services/auth.service.ts", () => ({ login: vi.fn(), logout: async () => {} }));
import { registerAuthRoutes } from "../src/server/routes/auth.ts";

const apps: ReturnType<typeof Fastify>[] = [];
beforeEach(() => {
  fake.settings = new Map<string, unknown>([["smtp.host", "mail.example.test"], ["smtp.from", "noreply@example.test"], ["mcp.publicUrl", "https://work.example.test/api/v1/mcp"]]);
  fake.member = { id: "member", username: "member", status: "ACTIVE", email: "member@example.test" };
  fake.lookups = []; fake.issued = []; fake.queued = [];
});
afterEach(async () => { await Promise.all(apps.splice(0).map(app => app.close())); });
async function appWithAuth() {
  const app = Fastify(); apps.push(app);
  await app.register(cookie); await app.register(csrf);
  await registerAuthRoutes(app);
  return app;
}
async function forgot(app: Awaited<ReturnType<typeof appWithAuth>>, identifier = "member", headers: Record<string, string> = {}) {
  return app.inject({ method: "POST", url: "/api/v1/auth/password/forgot", payload: { identifier }, headers });
}

it("重置邮件使用管理员保存的公网地址 origin，忽略 MCP endpoint 路径", async () => {
  const app = await appWithAuth();
  const response = await forgot(app);
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ ok: true, enabled: true });
  expect(fake.issued).toEqual(["member"]);
  expect(fake.queued).toHaveLength(1);
  expect(fake.queued[0]).toMatchObject({ kind: "email.send", payload: { to: "member@example.test" } });
  expect(fake.queued[0]?.payload.text).toContain("https://work.example.test/reset?token=reset-token");
  expect(fake.queued[0]?.payload.text).not.toContain("/api/v1/mcp/reset");
});

it.each([
  { host: "attacker.example.test", "x-forwarded-proto": "https" },
  { host: "attacker.example.test:443", "x-forwarded-proto": "javascript" },
  { host: "attacker.example.test", "x-forwarded-proto": "https,http" },
  { host: "attacker.example.test", "x-forwarded-host": "other-attacker.example.test", "x-forwarded-proto": "http" },
])("攻击性请求头不改变重置邮件链接 %j", async headers => {
  const app = await appWithAuth(); await forgot(app, "member", headers);
  expect(fake.queued).toHaveLength(1);
  expect(fake.queued[0]?.payload.text).toContain("https://work.example.test/reset?token=reset-token");
  expect(fake.queued[0]?.payload.text).not.toContain("attacker");
});

it("可信地址允许自托管 HTTP 和非默认端口", async () => {
  fake.settings.set("mcp.publicUrl", "http://intranet.example.test:8080/api/v1/mcp/");
  const app = await appWithAuth(); await forgot(app);
  expect(fake.queued[0]?.payload.text).toContain("http://intranet.example.test:8080/reset?token=reset-token");
});

it.each([null, "", 42, "invalid-address", "javascript:alert(1)", "ftp://work.example.test/mcp", "https://user:password@work.example.test/mcp"])("未配置有效实例地址 %j 时统一关闭自助找回且不签发令牌", async address => {
  fake.settings.set("mcp.publicUrl", address);
  const app = await appWithAuth();
  const known = await forgot(app, "member", { host: "attacker.example.test", "x-forwarded-proto": "https" });
  fake.member = null;
  const unknown = await forgot(app, "missing");
  expect(known.statusCode).toBe(200);
  expect(known.json()).toEqual({ ok: false, enabled: false, message: "未配置实例访问地址，请联系管理员" });
  expect(unknown.json()).toEqual(known.json());
  expect(fake.lookups).toEqual([]);
  expect(fake.issued).toEqual([]);
  expect(fake.queued).toEqual([]);
});

it("SMTP 未配置时保留现有管理员找回提示且不签发令牌", async () => {
  fake.settings.delete("smtp.host");
  const app = await appWithAuth(); const response = await forgot(app);
  expect(response.json()).toEqual({ ok: false, enabled: false, message: "本实例未启用自助找回，请联系管理员重置密码" });
  expect(fake.issued).toEqual([]);
  expect(fake.queued).toEqual([]);
});

it.each(["missing", "DISABLED", "ANONYMIZED", "NO_EMAIL"])("账号 %s 和可找回账号的响应同形，只有 ACTIVE 邮箱账号入队", async status => {
  const app = await appWithAuth(); const active = await forgot(app);
  fake.issued = []; fake.queued = [];
  if (status === "missing") fake.member = null;
  else if (status === "NO_EMAIL") fake.member!.email = "";
  else fake.member!.status = status;
  const response = await forgot(app);
  expect(response.json()).toEqual(active.json());
  expect(fake.issued).toEqual([]);
  expect(fake.queued).toEqual([]);
});
