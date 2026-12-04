import "./_env.ts";
/**
 * 多副本在线状态界面验收（Round 61）——可重复执行、自建自清。
 * 两个真实浏览器上下文分别访问两个隔离 app 实例（共享同一测试库及同一独立缓存）：
 * A demo 在线 → B 临时成员登录后 A **无刷新**变 2 人 → 关 B 后仅 A 在线、顶栏头像组隐藏。
 */
import { chromium } from "playwright";
import { waitSnapshot } from "./presence-snapshot.mjs";
import postgres from "postgres";
import { join } from "node:path";
const A = process.env.A_URL;
const B = process.env.B_URL;
if (!A || !B || A === B || A !== process.env.FERONAVI_TEST_A_URL || B !== process.env.FERONAVI_TEST_B_URL) throw new Error("多副本地址必须由隔离 runner 提供");
if (!process.env.REDIS_URL) throw new Error("多副本在线验收必须使用隔离 runner 的真实共享缓存");
const DB = process.env.DATABASE_URL;
const stamp = Date.now().toString(36).slice(-6);
const U = `multiui${stamp}`;
const NAME = `多副本验收成员 ${stamp}`;
const PW = "multi-ui-pass-123456";
const results = [];
const check = (n, p, d = "") => { results.push(p); console.log(`  ${p ? "✓" : "✗"} ${n}${d ? "  " + d : ""}`); };
const waitGroup = (locator, state, timeout) => locator.waitFor({ state, timeout })
  .then(() => ({ ok: true, detail: "" }), (error) => ({ ok: false, detail: error.message.slice(0, 160) }));
const sql = postgres(DB, { max: 1 });
const browser = await chromium.launch({ channel: "chrome" });
const ctxA = await browser.newContext({ viewport: { width: 1440, height: 950 }, colorScheme: "light" });
await ctxA.addCookies([{ name: "feronavi_theme", value: "light", domain: "127.0.0.1", path: "/" }]);
const pageA = await ctxA.newPage();
let memberId = null;
try {
  await pageA.goto(`${A}/login`); await pageA.waitForTimeout(600);
  await pageA.evaluate(async (a) => { await fetch(`${a}/api/v1/auth/login`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: "demo", password: "demo-password-12345" }) }); }, A);
  await pageA.goto(`${A}/projects`, { waitUntil: "domcontentloaded" });
  const headerA = pageA.locator(".shell-header > .presence-avatars");
  const initial = await waitSnapshot(pageA, ["demo"], 2200);
  check("A 初始共享注册表仅自身在线", initial.ok, initial.detail);
  check("A 独自在线时顶栏隐藏头像组", await headerA.count() === 0);

  const created = await pageA.evaluate(async ({ a, u, name, pw }) => {
    const csrf = decodeURIComponent(document.cookie.match(/(?:^|;\s*)csrf_token=([^;]*)/)?.[1] || "");
    const r = await fetch(`${a}/api/v1/members`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", "x-csrf-token": csrf }, body: JSON.stringify({ username: u, name, email: `${u}@x.test`, password: pw }) });
    return { status: r.status, body: await r.json() };
  }, { a: A, u: U, name: NAME, pw: PW });
  memberId = created.body?.id ?? null;
  check("真实创建临时成员", created.status === 201 && !!memberId);

  const ctxB = await browser.newContext({ viewport: { width: 1280, height: 900 }, colorScheme: "light" });
  const pageB = await ctxB.newPage();
  await pageB.goto(`${B}/login`); await pageB.waitForTimeout(500);
  const loginB = await pageB.evaluate(async ({ b, u, pw }) => {
    const r = await fetch(`${b}/api/v1/auth/login`, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ username: u, password: pw }) });
    return r.status;
  }, { b: B, u: U, pw: PW });
  check("B 实例上临时成员登录", loginB === 200, String(loginB));
  const changedPassword = await pageB.evaluate(async ({ b, pw }) => {
    const csrf = decodeURIComponent(document.cookie.match(/(?:^|;\s*)csrf_token=([^;]*)/)?.[1] || "");
    const response = await fetch(`${b}/api/v1/auth/password/change`, {
      method: "POST", credentials: "same-origin",
      headers: { "content-type": "application/json", "x-csrf-token": csrf },
      body: JSON.stringify({ currentPassword: pw, newPassword: `${pw}-changed` }),
    });
    return response.status;
  }, { b: B, pw: PW });
  check("首次登录按策略修改临时成员密码", changedPassword === 200, String(changedPassword));
  const reloginB = await pageB.evaluate(async ({ b, u, pw }) => {
    const response = await fetch(`${b}/api/v1/auth/login`, {
      method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: u, password: `${pw}-changed` }),
    });
    return response.status;
  }, { b: B, u: U, pw: PW });
  check("修改密码后重新登录 B 实例", reloginB === 200, String(reloginB));
  await pageB.goto(`${B}/projects`, { waitUntil: "domcontentloaded" });
  // 两边必须读取同一份精确名单；A 的界面仍需在 6 秒内由跨实例事件更新。
  const [bOnline, aOnline, snapshotA, snapshotB] = await Promise.all([
    waitGroup(pageB.locator(".shell-header").getByRole("group", { name: "2 人在线", exact: true }), "visible", 2200),
    waitGroup(pageA.locator(".shell-header").getByRole("group", { name: "2 人在线", exact: true }), "visible", 6000),
    waitSnapshot(pageA, ["demo", U], 6000),
    waitSnapshot(pageB, ["demo", U], 6000),
  ]);
  check("B 看到「2 人在线」（共享注册表）", bOnline.ok, bOnline.detail);
  check("A 无刷新实时变「2 人在线」（跨实例）", aOnline.ok, aOnline.detail);
  check("A 实例共享注册表精确包含 A 与 B", snapshotA.ok, snapshotA.detail);
  check("B 实例共享注册表精确包含 A 与 B", snapshotB.ok, snapshotB.detail);
  await pageA.screenshot({ path: join(process.env.FERONAVI_TEST_DIRECTORY, "multi-instance-presence.png") });

  await ctxB.close();
  const [hidden, onlyA] = await Promise.all([
    waitGroup(headerA, "hidden", 7500),
    waitSnapshot(pageA, ["demo"], 7500),
  ]);
  check("B 关闭后 A 无刷新实时隐藏头像组（跨实例）", hidden.ok, hidden.detail);
  check("B 关闭后共享注册表精确回落为 A", onlyA.ok, onlyA.detail);
} finally {
  if (memberId) {
    try {
      await sql`delete from audit_entry where actor_id = ${memberId} or target_id = ${memberId}`;
      await sql`delete from activity_entry where actor_id = ${memberId}`;
      await sql`delete from role_assignment where member_id = ${memberId}`;
      await sql`delete from member where id = ${memberId}`;
    } catch (e) { console.error("[cleanup]", e.message); }
  }
  await sql.end(); await ctxA.close(); await browser.close();
}
const ok = results.filter(Boolean).length;
console.log(`\n  多副本在线状态验收 ${ok}/${results.length}`);
process.exit(ok === results.length ? 0 : 1);
