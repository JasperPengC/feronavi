import "./_env.ts";
/**
 * 在线状态界面验收（Round 25 长任务第 48 项）——可重复执行、自建自清。
 * 两个真实浏览器上下文（demo + 临时成员）→ 顶栏在线人数实时变化（SSE）→ 关闭一方后仅自己在线、头像组隐藏。
 */
import { chromium } from "playwright";
import { waitSnapshot } from "./presence-snapshot.mjs";
import { hash } from "@node-rs/argon2";
import postgres from "postgres";
const BASE = process.env.BASE;
const DB = process.env.DATABASE_URL;
const stamp = Date.now().toString(36).slice(-5);
const U = `presence-ui-${stamp}`;
const PW = "presence-ui-pass-123456";
const results = [];
const check = (n, p, d = "") => { results.push(p); console.log(`  ${p ? "✓" : "✗"} ${n}${d ? "  " + d : ""}`); };
const waitGroup = (locator, state, timeout) => locator.waitFor({ state, timeout })
  .then(() => ({ ok: true, detail: "" }), (error) => ({ ok: false, detail: error.message.slice(0, 160) }));
const sql = postgres(DB, { max: 1 });
const browser = await chromium.launch({ channel: "chrome" });
let ctxA = null, ctxB = null, memberId = null;
try {
  const pwHash = await hash(PW, { memoryCost: 19456, timeCost: 2, parallelism: 1 });
  const [m] = await sql`insert into member (username, email, name, status, timezone, password_hash)
    values (${U}, ${U + "@x.test"}, ${"在线验收成员"}, 'ACTIVE', 'Asia/Shanghai', ${pwHash}) returning id`;
  memberId = m.id;
  const [role] = await sql`select id from role where key = 'MEMBER'`;
  await sql`insert into role_assignment (member_id, role_id, scope_type, scope_id) values (${memberId}, ${role.id}, 'ORG', null)`;

  ctxA = await browser.newContext({ viewport: { width: 1440, height: 950 }, colorScheme: "light" });
  await ctxA.addCookies([{ name: "feronavi_theme", value: "light", domain: "127.0.0.1", path: "/" }]);
  const pageA = await ctxA.newPage();
  await pageA.goto(`${BASE}/login`);
  await pageA.evaluate(async () => { await fetch("/api/v1/auth/login", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "demo", password: "demo-password-12345" }) }); });
  await pageA.goto(`${BASE}/projects`, { waitUntil: "domcontentloaded" });
  const headerA = pageA.locator(".shell-header > .presence-avatars");
  const initial = await waitSnapshot(pageA, ["demo"], 2500);
  check("A 初始后端仅自身在线", initial.ok, initial.detail);
  check("A 独自在线时顶栏隐藏头像组", (await headerA.count()) === 0);

  ctxB = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: "light" });
  const pageB = await ctxB.newPage();
  await pageB.goto(`${BASE}/login`);
  const loginB = await pageB.evaluate(async ({ u, pw }) => {
    const r = await fetch("/api/v1/auth/login", { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: u, password: pw }) });
    return r.status;
  }, { u: U, pw: PW });
  check("B 用临时成员登录成功", loginB === 200, String(loginB));
  await pageB.goto(`${BASE}/projects`, { waitUntil: "domcontentloaded" });
  // 精确等待真实界面和快照，6 秒内必须收到上线变化；不能靠 30 秒查询轮询通过。
  const [bOnline, aOnline, bothOnline] = await Promise.all([
    waitGroup(pageB.locator(".shell-header").getByRole("group", { name: "2 人在线", exact: true }), "visible", 2200),
    waitGroup(pageA.locator(".shell-header").getByRole("group", { name: "2 人在线", exact: true }), "visible", 6000),
    waitSnapshot(pageA, ["demo", U], 6000),
  ]);
  check("B 看到「2 人在线」", bOnline.ok, bOnline.detail);
  check("A 无刷新实时看到「2 人在线」", aOnline.ok, aOnline.detail);
  check("后端在线名单精确包含 A 与 B", bothOnline.ok, bothOnline.detail);
  await pageA.screenshot({ path: "/tmp/presence-online.png" });

  await ctxB.close(); ctxB = null;
  const [hidden, onlyA] = await Promise.all([
    waitGroup(headerA, "hidden", 7500),
    waitSnapshot(pageA, ["demo"], 7500),
  ]);
  check("B 关闭后 A 无刷新实时隐藏头像组", hidden.ok, hidden.detail);
  check("B 关闭后后端在线名单精确回落为 A", onlyA.ok, onlyA.detail);
} finally {
  try {
    if (memberId) {
      await sql`delete from role_assignment where member_id = ${memberId}`;
      await sql`delete from audit_entry where actor_id = ${memberId}`;
      await sql`delete from activity_entry where actor_id = ${memberId}`;
      await sql`delete from member where id = ${memberId}`;
    }
  } catch (e) { console.error("[cleanup]", e.message); }
  if (ctxB) await ctxB.close();
  if (ctxA) await ctxA.close();
  await sql.end();
  await browser.close();
}
const ok = results.filter(Boolean).length;
console.log(`\n  在线状态界面验收 ${ok}/${results.length}`);
process.exit(ok === results.length ? 0 : 1);
