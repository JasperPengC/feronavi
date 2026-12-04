import { expect, test } from "@playwright/test";
import { createIsolatedDatabase } from "../support/isolated-database.ts";
import { startIsolatedApp } from "../support/isolated-app.ts";

test.use({ channel: "chrome" });

test("侧栏随桌面折叠宽度收进导航列，手机保留独立菜单宽度", async ({ page }, testInfo) => {
  const database = await createIsolatedDatabase();
  let app: Awaited<ReturnType<typeof startIsolatedApp>> | undefined;
  try {
    app = await startIsolatedApp(database);
    const { baseURL } = app;
    const setup = await page.request.post(`${baseURL}/api/v1/setup/complete`, {
      data: {
        admin: { username: "sidebar-admin", email: "sidebar@example.invalid", name: "侧栏测试管理员", password: "sidebar-initial-password" },
        org: { name: "侧栏测试组织", defaultLocale: "zh-CN", defaultTimezone: "Asia/Shanghai" },
      },
    });
    expect(setup.status()).toBe(201);
    await page.setViewportSize({ width: 1440, height: 950 });
    await page.goto(`${baseURL}/login`);
    await page.locator("#username").fill("sidebar-admin");
    await page.locator("#password").fill("sidebar-initial-password");
    await page.locator('form button[type="submit"]').click();
    await expect(page).toHaveURL(/\/change-password\?/u);
    await page.locator("#cur").fill("sidebar-initial-password");
    await page.locator("#new").fill("sidebar-changed-password");
    await page.locator("#cfm").fill("sidebar-changed-password");
    await page.locator('form button[type="submit"]').click();
    await expect(page).toHaveURL(/\/login(?:\?.*)?$/u);
    await page.locator("#username").fill("sidebar-admin");
    await page.locator("#password").fill("sidebar-changed-password");
    await page.locator('form button[type="submit"]').click();
    await expect(page).toHaveURL(/\/projects$/u);
    await page.goto(`${baseURL}/workbench`, { waitUntil: "domcontentloaded" });

    const sidebar = page.locator(".shell-sidebar.sidebar");
    const shell = page.locator(".shell.app-frame");
    const geometry = () => shell.evaluate((element) => {
      const navigation = element.querySelector(".shell-sidebar.sidebar")!.getBoundingClientRect();
      const main = element.querySelector(".shell-main-col.app-main")!.getBoundingClientRect();
      return {
        width: Math.round(navigation.width),
        overlapsMain: navigation.right > main.left + 1,
        mainLeft: Math.round(main.left),
      };
    });

    await test.step("展开、折叠和恢复都让导航留在自己的列内", async () => {
      await expect.poll(geometry).toEqual({ width: 224, overlapsMain: false, mainLeft: 224 });
      await page.getByRole("button", { name: "收起侧栏", exact: true }).click();
      await expect(shell).toHaveClass(/sidebar-collapsed/u);
      await expect.soft.poll(geometry, { message: "折叠后侧栏应为 76px，不能覆盖主内容" }).toEqual({ width: 76, overlapsMain: false, mainLeft: 76 });
      await testInfo.attach("桌面折叠尺寸", { body: JSON.stringify(await geometry()), contentType: "application/json" });
      await page.getByRole("button", { name: "展开侧栏", exact: true }).click();
      await expect.poll(geometry).toEqual({ width: 224, overlapsMain: false, mainLeft: 224 });
    });

    await test.step("桌面折叠偏好不压缩手机弹出菜单", async () => {
      await page.getByRole("button", { name: "收起侧栏", exact: true }).click();
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(shell).not.toHaveClass(/sidebar-collapsed/u);
      await expect(sidebar).toHaveAttribute("data-open", "false");
      await page.getByRole("button", { name: "打开导航", exact: true }).click();
      await expect(page.getByRole("dialog", { name: "主导航", exact: true })).toBeVisible();
      await expect(sidebar).toHaveAttribute("aria-modal", "true");
      await expect.poll(() => sidebar.evaluate(element => {
        const bounds = element.getBoundingClientRect();
        return { width: Math.round(bounds.width), left: Math.round(bounds.left), right: Math.round(bounds.right) };
      })).toEqual({ width: 248, left: 0, right: 248 });
      await expect(page.locator(".shell-scrim")).toBeVisible();
      await sidebar.getByRole("button", { name: "关闭导航", exact: true }).click();
      await expect(sidebar).toHaveAttribute("data-open", "false");
      await page.setViewportSize({ width: 1440, height: 950 });
      await expect(shell).toHaveClass(/sidebar-collapsed/u);
      await expect.soft.poll(geometry).toEqual({ width: 76, overlapsMain: false, mainLeft: 76 });
    });
  } finally {
    await app?.stop();
    await database.cleanup();
  }
});
