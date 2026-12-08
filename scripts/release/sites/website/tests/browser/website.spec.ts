import { test, expect } from '@playwright/test';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { AxeResults } from 'axe-core';

test('双语文档切换保留当前页面，主题选择刷新后保留', async ({ page }) => {
  await page.goto('/zh/docs/mcp/?client=cursor');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('MCP 接入');
  await page.getByRole('link', { name: 'English', exact: true }).click();
  await expect(page).toHaveURL(/\/en\/docs\/mcp\/\?client=cursor/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('MCP integration');
  await page.getByRole('button', { name: 'Toggle color theme' }).click();
  await page.getByRole('menuitemradio', { name: 'Dark', exact: true }).click();
  const theme = await page.locator('html').getAttribute('data-theme');
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute('data-theme', theme!);
  await page.getByRole('button', { name: 'Toggle color theme' }).click();
  await page.getByRole('menuitemradio', { name: 'Light', exact: true }).click();
  await expect(page.locator('html')).not.toHaveAttribute('data-theme', theme!);
  await page.getByRole('link', { name: '中文', exact: true }).click();
  await expect(page).toHaveURL(/\/zh\/docs\/mcp\/\?client=cursor/);
});

test('首页产品预览支持鼠标和键盘，FAQ 可以展开折叠', async ({ page }) => {
  await page.goto('/zh/');
  await page.getByRole('tab', { name: '项目看板' }).click();
  await expect(page.locator('#preview-1')).toBeVisible();
  await expect(page.locator('#preview-0')).toBeHidden();
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('#preview-2')).toBeVisible();
  await page.keyboard.press('Home');
  await expect(page.locator('#preview-0')).toBeVisible();
  const question = page.locator('.faq-list summary').first();
  await question.click();
  await expect(page.locator('.faq-list details').first()).toHaveAttribute('open', '');
  await question.click();
  await expect(page.locator('.faq-list details').first()).not.toHaveAttribute('open', '');
});

test('协作预览可用鼠标和键盘切换，且不会改变首屏预览', async ({ page }) => {
  for (const locale of ['zh', 'en']) {
    await page.goto(`/${locale}/`);
    const hero = page.locator('#product');
    await hero.getByRole('tab').nth(1).click();
    const collaboration = page.locator('#delivery');
    const tabs = collaboration.getByRole('tab');
    await expect(tabs).toHaveCount(2);
    await expect(collaboration.getByRole('tabpanel')).toHaveCount(1);
    await expect(collaboration.getByRole('tabpanel').locator('img').first()).toHaveAttribute('src', /wiki-light/);
    await tabs.nth(1).click();
    await expect(collaboration.getByRole('tabpanel').locator('img').first()).toHaveAttribute('src', /timeline-light/);
    await expect(tabs.nth(1)).toHaveAttribute('aria-selected', 'true');
    await page.keyboard.press('ArrowRight');
    await expect(tabs.first()).toBeFocused();
    await expect(collaboration.getByRole('tabpanel').locator('img').first()).toHaveAttribute('src', /wiki-light/);
    await page.keyboard.press('End');
    await expect(tabs.nth(1)).toBeFocused();
    await page.keyboard.press('Home');
    await expect(tabs.first()).toBeFocused();
    await expect(hero.getByRole('tab').nth(1)).toHaveAttribute('aria-selected', 'true');
    await expect(page.locator('#preview-1')).toBeVisible();
    await expect(page.locator('#preview-0')).toBeHidden();
  }
});

test('Agent 示例在执行前等待人工确认，完成后可重置', async ({ page }) => {
  await page.goto('/zh/');
  await page.getByRole('button', { name: '运行示例', exact: true }).click();
  await expect(page.locator('#workflow-shell')).toHaveAttribute('data-state', 'awaiting');
  await expect(page.locator('#workflow-findings')).toBeVisible();
  await expect(page.locator('#workflow-plan > ol > li')).toHaveCount(2);
  await expect(page.locator('#workflow-plan')).toContainText('步骤 1 新建的任务');
  await expect(page.locator('#workflow-plan dl').first()).toContainText('PORTAL');
  await expect.poll(() => page.locator('#agents').evaluate(section => {
    const content = section.querySelector('.scene-composition')!.getBoundingClientRect();
    return content.bottom <= section.getBoundingClientRect().bottom;
  }), { message: '完整计划展开后，Agent 屏不得与下一屏重叠' }).toBe(true);
  await expect(page.getByRole('button', { name: '确认执行', exact: true })).toBeEnabled();
  await expect(page.locator('#workflow-result')).toBeHidden();
  await page.getByRole('button', { name: '确认执行', exact: true }).click();
  await expect(page.locator('#workflow-shell')).toHaveAttribute('data-state', 'complete');
  await expect(page.locator('#workflow-result')).toBeVisible();
  await expect(page.locator('#workflow-result')).toContainText('PORTAL-128');
  await expect(page.locator('#workflow-result')).toContainText('PORTAL-129');
  await page.getByRole('button', { name: '重新运行', exact: true }).click();
  await expect(page.locator('#workflow-shell')).toHaveAttribute('data-state', 'ready');
  await expect(page.locator('#workflow-result')).toBeHidden();
  await expect(page.locator('#workflow-findings')).toBeHidden();
});

test('切换待确认的 Code Mode 场景后，只能确认新场景的计划和回执', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/zh/');
  await page.getByRole('button', { name: '运行示例', exact: true }).click();
  await expect(page.locator('#workflow-shell')).toHaveAttribute('data-state', 'awaiting');
  await page.getByRole('button', { name: '生成迭代总结', exact: true }).click();
  await expect(page.locator('#workflow-plan')).toBeHidden();
  await expect(page.getByRole('button', { name: '确认执行', exact: true })).toBeHidden();
  await page.getByRole('button', { name: '运行示例', exact: true }).click();
  await expect(page.locator('#workflow-shell')).toHaveAttribute('data-state', 'awaiting');
  await expect(page.locator('#workflow-plan > ol > li')).toHaveCount(1);
  await expect(page.locator('#workflow-plan')).toContainText('Sprint 12');
  await expect(page.locator('#workflow-plan')).not.toContainText('步骤 1 新建的任务');
  await page.getByRole('button', { name: '确认执行', exact: true }).click();
  await expect(page.locator('#workflow-result')).toContainText('Sprint 12');
  await expect(page.locator('#workflow-result')).not.toContainText('PORTAL-128');
});

test('切换 Agent 场景取消旧演示，英文场景同样可运行', async ({ page }) => {
  await page.goto('/zh/');
  await page.getByRole('button', { name: '运行示例', exact: true }).click();
  await page.getByRole('button', { name: '生成迭代总结', exact: true }).click();
  await expect(page.locator('#workflow-shell')).toHaveAttribute('data-state', 'ready');
  await expect(page.locator('#workflow-prompt')).toContainText('总结');
  await expect(page.getByRole('button', { name: '确认执行', exact: true })).toBeHidden();
  await page.getByRole('link', { name: 'English', exact: true }).click();
  await page.getByRole('button', { name: 'Run example', exact: true }).click();
  await expect(page.locator('#workflow-shell')).toHaveAttribute('data-state', 'awaiting');
  await page.getByRole('button', { name: 'Confirm actions', exact: true }).click();
  await expect(page.locator('#workflow-shell')).toHaveAttribute('data-state', 'complete');
});

test('搜索覆盖中英文、空结果恢复、关闭后返回焦点', async ({ page }) => {
  await page.goto('/zh/docs/overview/');
  await page.getByRole('button', { name: '搜索文档' }).click();
  await page.getByRole('searchbox').fill('MCP');
  await expect(page.locator('.search-result').first()).toBeVisible();
  await page.getByRole('searchbox').fill('zzzznotarealwordzzzz');
  await expect(page.locator('.search-message')).toContainText('没有找到');
  await page.getByRole('searchbox').fill('');
  await expect(page.locator('.search-message')).toContainText('输入关键词');
  await page.getByRole('searchbox').fill('部署');
  await expect(page.locator('.search-result').first()).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toBeHidden();
  await expect(page.getByRole('button', { name: '搜索文档' })).toBeFocused();
  await page.getByRole('link', { name: 'English', exact: true }).click();
  await expect(page).toHaveURL(/\/en\/docs\/overview\//);
  await page.waitForLoadState('load');
  await page.keyboard.press('Control+k');
  await page.getByRole('searchbox').fill('deployment');
  await expect(page.locator('.search-result').first()).toBeVisible();
  await page.locator('.search-result').first().click();
  await expect(page).toHaveURL(/\/en\//);
});

test('文档代码与首页部署命令可复制到剪贴板', async ({ page }) => {
  await page.goto('/zh/docs/quick-start/');
  const code = await page.locator('.prose pre code').first().textContent();
  await page.getByRole('button', { name: '复制代码' }).first().click();
  await expect(page.locator('.code-copy').first()).toHaveText('已复制');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(code);
  await page.goto('/zh/');
  await page.getByRole('button', { name: '复制代码' }).click();
  const install = await page.evaluate(() => navigator.clipboard.readText());
  expect(install).toBe('sha256sum -c SHA256SUMS\nbash install.sh check\nbash install.sh install');
});

test('手机搜索结果可用滚轮访问底部，清空后再搜索仍可滚动', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/zh/docs/overview/');
  await page.getByRole('button', { name: '搜索文档' }).click();
  for (let attempt = 0; attempt < 2; attempt++) {
    await page.getByRole('searchbox').fill('MCP');
    await expect.poll(() => page.locator('.search-result').count()).toBeGreaterThan(1);
    const first = page.locator('.search-result').first();
    const initialY = (await first.boundingBox())!.y;
    const contentHeight = await page.locator('#search-results-content').evaluate(element => element.scrollHeight);
    await page.locator('#search-results').hover();
    await page.mouse.wheel(0, contentHeight);
    await expect.poll(async () => (await first.boundingBox())!.y).toBeLessThan(initialY);
    await expect(page.locator('.search-result').last()).toBeInViewport();
    await page.getByRole('searchbox').fill('');
    await expect(page.locator('.search-message')).toContainText('输入关键词');
  }
});

test('所有布局使用全宽，在目标断点无横向溢出，手机文档导航可关闭', async ({ page }) => {
  for (const width of [390, 768, 941, 1440, 1920]) {
    await page.setViewportSize({ width, height: 1000 });
    for (const path of ['/zh/', '/en/', '/zh/docs/mcp/', '/en/docs/mcp/', '/en/docs/deployment/', '/zh/docs/releases/', '/en/docs/releases/', '/zh/docs/cli/', '/en/docs/cli/', '/zh/docs/operations/', '/en/docs/operations/']) {
      await page.goto(path);
      await expect(page.locator('body > .os-scrollbar-vertical')).toBeAttached();
      const sizes = await page.evaluate(() => ({ viewport: innerWidth, doc: document.documentElement.clientWidth, scroll: document.documentElement.scrollWidth, main: document.querySelector('main')!.getBoundingClientRect().width, shell: document.querySelector('.docs-shell')?.getBoundingClientRect().width }));
      expect(sizes.scroll, `${width} ${path} 横向溢出`).toBeLessThanOrEqual(width);
      expect(sizes.doc).toBe(width);
      expect(Math.round(sizes.shell || sizes.main)).toBe(width);
    }
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/zh/docs/mcp/');
  await page.getByRole('button', { name: '文档导航' }).click();
  await expect(page.locator('#docs-sidebar')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#docs-sidebar')).toBeHidden();
  await page.getByRole('button', { name: '打开导航' }).click();
  await expect(page.locator('#mobile-menu')).toBeVisible();
  await page.locator('#mobile-menu a').first().click();
  await expect(page.locator('#mobile-menu')).toBeHidden();
});

test('悬浮滚动条默认隐藏，滚动后出现且不改变内容宽度', async ({ page }) => {
  await page.goto('/zh/');
  await page.mouse.move(0, 0);
  const scrollbar = page.locator('body > .os-scrollbar-vertical');
  await expect(scrollbar).toHaveCSS('opacity', '0');
  const before = await page.locator('.hero').evaluate(el => el.getBoundingClientRect().width);
  await page.mouse.wheel(0, 500);
  await expect(scrollbar).toHaveCSS('opacity', '1');
  expect(await page.locator('.hero').evaluate(el => el.getBoundingClientRect().width)).toBe(before);
  await expect(scrollbar).toHaveCSS('opacity', '0');
});

test('首页整屏滚动，并且章节导航跟随当前屏幕', async ({ page }) => {
  await page.goto('/zh/');
  await page.mouse.move(500, 500);
  await page.mouse.wheel(0, 600);
  await expect.poll(() => page.locator('#agents').evaluate(el => Math.round(el.getBoundingClientRect().top))).toBe(76);
  await expect(page.getByRole('navigation', { name: '页面章节' }).getByRole('link', { name: 'Agent 协作', exact: true })).toHaveAttribute('aria-current', 'location');
  await page.getByRole('navigation', { name: '页面章节' }).getByRole('link', { name: '项目知识', exact: true }).click();
  await expect.poll(() => page.locator('#knowledge').evaluate(el => Math.round(el.getBoundingClientRect().top))).toBe(76);
  await expect(page.getByRole('navigation', { name: '页面章节' }).getByRole('link', { name: '项目知识', exact: true })).toHaveAttribute('aria-current', 'location');
});

test('首页与双语文档截图在所有断点保持完整原始比例，配对截图跟随主题', async ({ page }) => {
  test.setTimeout(120_000);
  await page.goto('/zh/docs/overview/');
  const initialOffset = await page.locator('.monitor-screen img:visible').evaluate(img => img.getBoundingClientRect().bottom - img.parentElement!.getBoundingClientRect().bottom);
  expect(initialOffset, '直接打开文档时，截图底部和 footer 不应被裁切').toBeCloseTo(0, 1);
  const docs = ['overview', 'documents', 'assistant', 'work-items', 'projects'];
  for (const width of [390, 768, 1440, 1920]) {
    await page.setViewportSize({ width, height: 1000 });
    for (const locale of ['zh', 'en']) {
      for (const path of [`/${locale}/`, ...docs.map(slug => `/${locale}/docs/${slug}/`)]) {
        await page.goto(path);
        for (const theme of ['light', 'dark']) {
          await page.evaluate(value => { document.documentElement.dataset.theme = value; }, theme);
          const tabs = page.getByRole('tab');
          const count = await tabs.count();
          for (let index = 0; index < Math.max(count, 1); index++) {
            if (count) await tabs.nth(index).click();
            const images = page.locator('main img[src^="/screenshots/"]:visible');
            await expect(images.first()).toBeVisible();
            for (const image of await images.all()) {
              await image.scrollIntoViewIfNeeded();
              await expect(image).toHaveJSProperty('complete', true);
              const dimensions = await image.evaluate(element => {
                const img = element as HTMLImageElement;
                const rect = img.getBoundingClientRect();
                const screen = img.closest('.monitor-screen')!.getBoundingClientRect();
                return { src: img.getAttribute('src')!, naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight, width: rect.width, height: rect.height, fit: getComputedStyle(img).objectFit, topOffset: rect.top - screen.top, bottomOffset: rect.bottom - screen.bottom };
              });
              expect(dimensions.naturalWidth, dimensions.src).toBeGreaterThan(0);
              expect(dimensions.width / dimensions.height, `${width} ${path} ${theme} ${dimensions.src}`).toBeCloseTo(dimensions.naturalWidth / dimensions.naturalHeight, 2);
              expect(dimensions.fit, dimensions.src).not.toBe('cover');
              expect(dimensions.topOffset, `${width} ${path} ${theme} 截图顶部应贴合屏幕`).toBeCloseTo(0, 1);
              expect(dimensions.bottomOffset, `${width} ${path} ${theme} 截图底部和 footer 不应被裁切`).toBeCloseTo(0, 1);
              expect(dimensions.src, `${path} 的所有截图都应适配主题`).toContain(`-${theme}.webp`);
            }
          }
        }
      }
    }
  }
});

test('所有生成页面的内部链接、图片和锚点均可解析', async ({ request }) => {
  const files: string[] = [];
  async function walk(dir: string) { for (const entry of await readdir(dir, { withFileTypes: true })) { if (entry.isDirectory() && entry.name !== 'pagefind') await walk(join(dir, entry.name)); else if (entry.isFile() && entry.name.endsWith('.html')) files.push(join(dir, entry.name)); } }
  await walk('dist');
  const targets = new Set<string>();
  for (const file of files) {
    const html = await readFile(file, 'utf8');
    for (const match of html.matchAll(/(?:href|src)="(\/[^"\s]*)"/g)) targets.add(match[1]);
  }
  for (const target of targets) {
    const response = await request.get(target.split('#')[0]);
    expect(response.ok(), target).toBeTruthy();
    const fragment = target.split('#')[1];
    if (fragment && response.headers()['content-type']?.includes('html')) expect(await response.text(), target).toContain(`id="${decodeURIComponent(fragment)}"`);
  }
});

test('中英首页与文档在手机和桌面、明暗主题下满足基本无障碍要求', async ({ page }) => {
  const axeSource = await readFile('node_modules/axe-core/axe.min.js', 'utf8');
  for (const width of [390, 1440]) {
    await page.setViewportSize({ width, height: 1000 });
    for (const path of ['/zh/', '/en/', '/zh/docs/overview/', '/en/docs/documents/', '/zh/docs/releases/', '/en/docs/releases/', '/zh/docs/cli/', '/en/docs/cli/']) {
      await page.goto(path);
      await page.addScriptTag({ content: axeSource });
      for (const theme of ['light', 'dark']) {
        await page.evaluate(async value => {
          document.documentElement.dataset.theme = value;
          await Promise.all(document.getAnimations().filter(animation => animation instanceof CSSTransition).map(animation => animation.finished.catch(() => {})));
        }, theme);
        const violations = await page.evaluate(async () => {
          const axe = (window as unknown as { axe: { run: () => Promise<AxeResults> } }).axe;
          return (await axe.run()).violations.map(({ id, nodes }) => ({ id, targets: nodes.map(node => node.target) }));
        });
        expect(violations, `${width} ${path} ${theme}`).toEqual([]);
      }
    }
  }
});
