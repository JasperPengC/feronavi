# Feronavi 官网

Feronavi 的产品介绍与中英文用户指南。网站使用 Astro 静态生成，用户文档位于 `src/content/docs/zh/` 和 `src/content/docs/en/`。

## 本地运行

需要 Node.js 24 与项目依赖。

```bash
npm ci
npm run dev
npm test
npm run check
npm run build
```

构建输出为 `dist/`，包含静态页面与 Pagefind 搜索索引。配置 `SITE_URL`、`PUBLIC_GITHUB_URL` 时按实际部署环境填写；默认主域名为 feronavi.com，产品仓库为 JasperPengC/feronavi。

## 内容与资产

首页入口、MCP/CLI、安装、导入、备份和升级说明跟随产品候选更新。平台、CLI、MCP、数据库和缓存独立编号，下载安装前核对正式发布清单。示例交互和真实操作预览分别标注，不把示例结果当作供应商或用户试用证明。

正式展示截图位于 `public/screenshots/`，使用产品的原生产品截图和明暗配对；`ProductShot.astro` 保留完整比例。用户指南、运行源码、必要测试和展示资产保留公开。设计、评审、计划和原始证据只留本机，`check:public-docs` 检查 Git 索引，即使资料已被忽略也不能继续跟踪。

## 发布

本地构建不执行远端发布。部署静态产物前，核对页面、双语入口、版本、链接、安装附件及用户指南，并取得当前批次的远端授权。
