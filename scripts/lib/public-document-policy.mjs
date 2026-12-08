/** Public user documentation is opt-in; development records remain local. */
export const publicUserDocuments = Object.freeze([
  "README.md", "README.en.md", "UPGRADING.md", "CLI.md",
  "CLI.en.md", "CODE_MODE.md", "SECURITY.md", "CHANGELOG.md",
]);
const screenshotNames = [
  "01-workbench-dark", "02-project-overview", "03-board", "04-wiki-dark",
  "05-insights", "06-login", "07-settings", "08-timeline", "09-projects",
  "10-workbench-light", "11-wiki-light", "12-assistant",
];
export const publicScreenshotPaths = new Set(screenshotNames.map(name => "docs/screenshots/" + name + ".png"));
const extraUserDocuments = new Set(["docker/cache/README.md", "scripts/fixtures/README.md"]);
// 发布流水线所需的公开说明与已审阅站点内容；新增内部资料仍默认拒绝。
const releaseDocuments = new Set([
  'scripts/release/README.md', 'scripts/release/notes.md',
  'scripts/release/sites/profile/profile/README.md', 'scripts/release/sites/website/README.md',
  ...['zh', 'en'].flatMap(locale => [
    'deployment', 'faq', 'first-use', 'import-export', 'mcp', 'operations', 'overview', 'quick-start', 'releases',
  ].map(page => `scripts/release/sites/website/src/content/docs/${locale}/${page}.mdx`)),
]);

export function isPublicDocumentationPath(name) {
  if (publicScreenshotPaths.has(name)) return true;
  if (releaseDocuments.has(name)) return true;
  if (/(?:^|\/)docs\//i.test(name)) return false;
  return publicUserDocuments.includes(name) || extraUserDocuments.has(name)
    || /^packages\/[^/]+\/README(?:\.en)?\.md$/.test(name)
    || /(?:^|\/)(?:LICENSE|NOTICE)(?:\.md|\.txt)?$/i.test(name);
}

export function privateDocumentationPaths(names) {
  return names.filter(name => (/(?:^|\/)docs\//i.test(name) || /\.(?:md|mmd)$/i.test(name))
    && !isPublicDocumentationPath(name));
}
