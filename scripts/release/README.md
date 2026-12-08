# 发布维护

正式版本由 `vX.Y.Z` 标签触发 `.github/workflows/ci.yml`。Actions 完成质量门禁、原生 AMD64/ARM64 构建和验收、候选镜像的匿名安装复验以及公开附件打包。本机用已有 GitHub 登录执行仓库内的发布交接脚本，发布同一批已验产物并同步官网和组织主页。无需创建个人 Token 或配置 Actions Secrets，本机凭据不会传入 Actions。

## 发布前

- 核对版本、组件固定标签、更新说明和 `notes.md`，完成本地回归与审阅。
- 准备 `sites/manifest.json`：记录官网和组织主页远端基线、完整公开文件清单与哈希、目标 Git tree；仅保存变化后的公开文件。远端基线变化时停止，不覆盖。
- 使用 `gh auth status` 确认本机已有登录。该账号需有主仓和两个站点仓库写权限、三个 GHCR 镜像包写权限；私有官网还需读取 Commit statuses。需要重新登录时按浏览器提示授权，不在聊天或日志中粘贴凭据。
- 在最终干净提交上运行 `node scripts/release/local-release.mjs preflight` 与 `node scripts/release/sync-sites.mjs preflight`，检查权限、固定标签/Release 不存在以及站点基线。
- 取得本版本整批授权后，main 与版本标签原子推送，只触发一轮 CI，不额外 dispatch。`workflow_dispatch` 只验证，不发布。

## 同一轮运行的交接

1. Actions 的两个原生 integration 任务完成所有既有门禁，导出已验收的三镜像 tar.gz、镜像身份和净化扫描报告。
2. 两个平台都成功后，在同一干净提交上运行 `node scripts/release/local-release.mjs stage <runId>`。脚本从 GitHub API 核验标签、提交、首次运行和所有上游任务结果，下载该轮产物，逐项核对归档哈希和镜像 ID，再发布唯一候选标签并合并多架构摘要。镜像不重建。
3. Actions 等待同轮候选镜像，匿名核对 registry 摘要与原始镜像记录，在两个原生平台分别拉取精确摘要并复验公开 CLI/MCP 包和四服务安装。随后打包源码、安装器、文档、公开 npm 归档、双架构扫描证据和发布清单。
4. 同一轮 Actions 全部成功后，运行 `node scripts/release/local-release.mjs finalize <runId>`。脚本核验成功运行与所有回执，再检查 Actions 附件的白名单、大小和 SHA-256；本机不重新打包。固定版本存在时拒绝覆盖，公开附件匿名下载一致后才更新 app/latest 和 Release latest。
5. 依次运行 `node scripts/release/sync-sites.mjs publish profile <runId>` 和 `node scripts/release/sync-sites.mjs publish website <runId>`。脚本核验成功运行和公开 Release，应用已审阅快照、检查基线、推送并回读结果；官网需完成 test/check/build，并等 Vercel 部署成功、线上发布页版本正确。

npm CLI/MCP 版本独立维护，本流程复用并核验已发布包，不执行 npm publish。所有公开上传均为显式白名单；数据库、环境变量、原始容器配置和业务日志不会作为附件上传。

## 失败与收尾

工作流与交接脚本只接受首次运行。任何门禁或远端写入失败立即停止；保留失败证据，集中修复并重新确认安排，不自动重跑、重试写入或移动正式标签。之前成功的部分写入可能仍存在，须按实际状态处理，不能声称整批完成。

结束后回读双架构镜像摘要、Release 附件和校验和、官网及组织主页。Docker 发布认证使用本机临时私有目录，脚本结束时清理；不创建需要用户记住和维护的长期发布 Secret。日常实例数据及回退备份不参与清理。
