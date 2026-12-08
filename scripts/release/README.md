# 发布维护

正式版本由 `vX.Y.Z` 标签触发 `.github/workflows/ci.yml`。通过全部质量和两个原生平台验收后，同一运行调用 `release.yml` 完成候选镜像、匿名安装、正式 Release 和站点同步。`workflow_dispatch` 只验证，不发布。工作流只接受首次运行；失败后保留失败记录，集中修复并重新确认发布安排，不自动重跑或移动正式标签。

## 发布前

- 核对版本、组件固定标签、更新说明和 `notes.md`，完成本地回归与审阅。
- 准备 `sites/manifest.json`：记录官网和组织主页当前远端基线、完整公开文件清单/哈希与目标 Git tree；仅将变化后的公开文件保存到对应 overlay 目录。删除的内部文件只通过清单排除，不把其内容带进补丁或附件。同步若遇远端变化会停止。
- 取得本版本的整批授权，再于临近发布时配置当次 `GHCR_RELEASE_TOKEN`、`WEBSITE_RELEASE_TOKEN`、`PROFILE_RELEASE_TOKEN`。Release 使用内置 `GITHUB_TOKEN`，不另存长期 Token。本机登录凭据不得自动复制到 Actions。GHCR 凭据用户名默认仓库 owner；专用账号需相应调整工作流用户名。
- 确认 GHCR 的 app/db/cache 包已公开，账号能写这三个包；两个站点凭据分别能写各自仓库 main。只读预检能核对账号权限与基线，但不能完全证明 fine-grained Token 的 Contents 写范围，配置时必须明确核对。
- 当次 GHCR classic PAT 仅需 `read:packages`、`write:packages`；官网 fine-grained PAT 限定 `JasperPengC/feronavi-website`，授予 `Contents: Read and write` 与 `Commit statuses: Read`；组织主页 fine-grained PAT 限定 `feronavi/.github`，授予 `Contents: Read and write`。官网是私有仓库，部署状态只读权限会在写入前对基线提交预检。
- main 与版本标签统一推送，只由标签触发一次 CI，不额外 dispatch。

## 产物与发布顺序

原生 integration 只交接已验收镜像 tar.gz、文件哈希和公开扫描报告。后续任务逐项检查 commit、run、attempt、架构、镜像 ID、tar 哈希与 registry digest，不重新构建。候选标签用于匿名安装复验；两个架构都通过后才创建固定版本标签和 Release。固定版本已存在时拒绝覆盖。

npm CLI/MCP 版本独立维护，本流程只复用并校验已发布的包，不执行 npm publish。公开附件来自显式清单；不上传数据库、配置、业务日志或原始 inspect。

固定镜像和 Release 附件发布后，匿名下载复核附件，再更新 app/latest 与 Release latest。最后同步组织主页及官网，官网沿用其 Vercel Git 集成；工作流等待部署成功并检查线上发布页。

## 运行结束

检查 Actions 各 job、两个平台镜像摘要、公开附件与校验和、官网和组织主页结果。失败不算整批成功；即使产品已发布，站点同步失败也须单独报告。

无论成功或失败，删除本次临时 Actions Secrets，并撤销当次专用凭据；保留不含秘密的发布回执。删除 Secret 不会撤销已创建的 Token，撤销需在签发端完成。不要删除日常实例的数据或回退备份。
