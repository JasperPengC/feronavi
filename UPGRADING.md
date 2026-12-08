# 0.5.0 安装、升级与恢复

以下步骤对应 0.5.0。下载安装前，确认[正式版本页](https://github.com/JasperPengC/feronavi/releases/tag/v0.5.0)已提供目标镜像、源码包、安装附件及校验和；文档中的版本号不代表产物已经发布。

Feronavi 是自托管软件。0.5.0 增加固定版本引导安装、个人/团队首次使用、有限只读示例、完整基础文件映射和三条助手任务草稿；沿用需求变更、测试复测、交付门禁、MCP 与 CLI 的权限和确认机制。

应用与 worker 为 `0.5.0`；数据库为 `16-0.2.2`（PostgreSQL 16），缓存为 `feronavi-cache:8-0.1.1`。stdio 桥接包为 `feronavi-mcp@0.2.0`，独立 CLI 为 `feronavi-cli@0.1.0`，需要 Node.js 20 或更高版本；安装与令牌兼容性见 [CLI 指南](CLI.md)。它们独立编号，工具定义与权限来自服务端。目标镜像平台为 Linux amd64 / arm64，不含32位ARM；实际验收范围以正式发布说明为准。旧数据库 `16-0.2.1` 和缓存 `8-0.1.0` 的固定标签保持不变；本版使用新标签提供双架构产物。

Code Mode 的新表和历史记录读取策略由迁移自动创建。已有会话保留保存的 `tool_mode`，历史缺省值仍为 `tools`；内置助手新会话默认 Tools，多步任务可手动切换 Code Mode 并新建会话。外部配置生成器、自动发现及 stdio 默认 Code，服务端握手须支持 v1。连接旧平台或继续使用传统工具时，桥接器须显式传 `--mode tools`（或 `FERONAVI_MODE=tools`）；既有 HTTP `/api/v1/mcp` 仍是 Tools 入口。写操作仍需用户核对完整计划后确认，详见 [Code Mode 说明](CODE_MODE.md)。

数据库镜像使用 Alpine 官方签名的安全修复包替代自维护 XML 补丁，PostgreSQL 主版本及持久化卷布局保持兼容。升级前仍须停写、完整备份，并在独立实例完成恢复验证。Token 用量随模型和任务变化，不承诺固定节省比例。

## 0.4.1 配置变化

- 邮件密码找回需要邮件配置和管理员保存的有效 `mcp.publicUrl`。在 MCP 接入设置中保存反向代理后的完整公开地址；恢复邮件使用该地址的 origin。未配置有效地址时登录页不提供邮件找回入口。
- 更换 AI 模型服务地址时，重新提供对应服务的 API Key；旧密钥不再自动发送到新地址。
- 项目白名单令牌可在 0.4.1 正常完成 CLI 身份查询和 `--assignee me`。保留原有令牌范围，无需扩大权限。
- 0.4.0 → 0.4.1 时数据库 `16-0.2.1`、缓存 `8-0.1.0` 和 MCP `0.2.0` 不变；升级到本版时同步采用上面的新数据库与缓存标签；仍执行停写、备份和恢复核验。

## 全新安装

当前源码的 `scripts/install.sh` 提供 `check`、`install`、`diagnose` 三个入口，适用 Linux amd64 / arm64 的全新或空目录，使用现有四服务 Compose；具体命令见中英 README。固定版本安装附件以正式发布页实际清单为准，解包后先运行 `sha256sum -c SHA256SUMS`。安装用户不需要 Node.js，脚本不自动安装 Docker，也不用于升级已有实例。失败后保留 `.env`、Compose 和有限诊断，不执行删除数据卷的清理。

引导安装创建的目录可用 `bash scripts/install.sh diagnose --directory PATH` 重新读取对应项目状态。旧手工 Compose 实例继续使用原目录和原项目名执行 `docker compose ps`，不要让新的安装器猜测或重建项目。

确认 0.5.0 正式发布后，从该版本下载 `compose.yaml`，生成 `.env` 中的 `DB_PASSWORD`，执行 `docker compose up -d --wait`。默认仅绑定本机 `127.0.0.1:3000`；远程服务器可以先使用 SSH 转发：

```bash
ssh -L 3000:127.0.0.1:3000 user@your-server
```

在本机打开 `http://127.0.0.1:3000/setup` 完成组织和管理员初始化。首次登录会要求修改管理员密码；改密后重新登录。对团队开放使用时配置 HTTPS 反向代理和 WebSocket 转发，不要直接暴露数据库和缓存。

首次使用可选择个人或团队起点，也可跳过并从工作台或项目页标题旁的“首次使用”重新打开；收起后不再占用正文空间。个人可先创建项目与首个任务，团队再加入实际成员和分工；有限示例不要求模型或外部服务。进入助手后，个人推进、团队交接、知识依据三张卡只填可编辑草稿，仍需你发送并确认写入。没有模型时知识检索可使用关键词模式；向量检索须配置嵌入模型并完成索引。

## 从 0.4.1 或更早版本升级

保留原 Compose 目录、项目名、`.env`、数据库卷和应用数据卷；不执行 `down --volumes`，不重新初始化业务数据。新版本首次启动自动应用迁移。从 0.2.1 升级时，尚无版本历史的需求会捕获为 `BASELINE` 正文版本，表示升级时的当前内容，不伪造原始编辑历史。从 0.3.0 升级时，已有需求版本历史、作者和正文完整保留，不重新生成基线。

默认需求流程的“已验证”修正为完成类别，正常验收后可进入版本完成门禁。迁移只匹配未改动的原默认流程；已有自定义状态、流转或审批保持原样。使用自定义需求流程的项目，请在“项目设置 → 工作流”确认自己的验收终点属于完成类别；不要把仍需后续处理的状态提前设为完成。

1. 记录当前镜像 ID 和版本，安排短暂维护窗口，暂停写入。
2. 停止 `app` 和 `worker`，备份数据库及整个 `/data` 卷。主密钥、附件、安装状态必须与数据库来自同一备份窗口。
3. 确认目标产物已发布后下载模板：`curl -fL https://raw.githubusercontent.com/JasperPengC/feronavi/v0.5.0/compose.yaml -o compose.0.5.0.yaml`。对照模板更新现有 `compose.yaml`，保留原项目名、卷名、端口、挂载和其他定制配置；不要直接覆盖定制文件。0.2.1/0.3.0 的旧模板将缓存硬编码为 `valkey/valkey:8-alpine`，须同步目标模板的 `feronavi-cache` 配置。
4. 在 `.env` 设置 `FERONAVI_VERSION=0.5.0`、`FERONAVI_DB_VERSION=16-0.2.2` 和 `FERONAVI_CACHE_VERSION=8-0.1.1`，保留原数据库密码。运行 `docker compose config --images`，核对目标版本后，再执行 `docker compose pull db cache app worker`、`docker compose up -d --wait`。
5. 检查 `/health` 返回 `ok: true` 和 `database: ok`，检查 `/api/v1/system/status` 的版本；登录后核对成员与角色、自定义模板/工作流、旧需求/文档、附件下载和原令牌，再核对模型配置、调用历史与统计。模型索引需要重建时，等完成后再验收检索。

Linux 主机上的停写备份示例（在原 Compose 目录执行）：

```bash
umask 077
backup_dir="$(pwd)/backups/$(date +%Y%m%d-%H%M%S)"
mkdir -p "$backup_dir"
chmod 700 "$backup_dir"
docker compose stop app worker
docker compose exec -T db sh -c 'PGPASSWORD="$POSTGRES_PASSWORD" pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" --format=custom --no-owner --no-privileges' > "$backup_dir/database.dump"
docker compose run --rm --no-deps --user 0 --volume "$backup_dir:/backup" --entrypoint tar app -czf /backup/data.tar.gz -C /data .
(cd "$backup_dir" && sha256sum database.dump data.tar.gz > SHA256SUMS)
```

确认每条命令成功、两个归档非空并验证 `sha256sum -c SHA256SUMS` 后再升级。备份目录含敏感配置，应限制访问并复制到独立存储。使用对象存储附件时，同时按该存储的备份策略保存对象；本地 `/data` 备份不包含远端对象。

## AI 调用统计补记

模型调用结束后，用量先保存到 `DATA_DIR/ai-usage-pending`，再结算数据库。数据库短暂故障会重试；持续故障或进程重启后，后台 worker 会分批补记（每批最多 100 条，默认每 5 秒轮询）。只补写调用账本和配额，不重新请求模型；重复恢复不会重复累计，耗时保留调用当时的结束时间。

`DATA_DIR` 必须位于持久化存储，app 与负责恢复的 worker 需访问同一目录；官方 Compose 已共享 `/data` 卷。未配置 `DATA_DIR` 的源码运行默认使用 `/tmp/feronavi-data`，不能作为机器重启后的可靠存储。关闭所有 worker 会暂停自动补记。升级、备份、恢复时保留整个数据卷，勿把 `ai-usage-pending` 当作缓存清理。

日志只包含调用标识、状态、Token 和结束时间等计量字段，不保存回答、提示词或密钥；目录权限为 `0700`、文件为 `0600`。成功补记的日志会自动删除。损坏日志或缺少对应账本的日志移到 `ai-usage-pending/quarantine` 保留，并输出脱敏告警；需先核对数据库与数据卷的来源、对应调用记录以及文件完整性，再恢复原始日志，不能修改 Token 猜测补账。崩溃遗留的完整临时文件在 15 分钟后尝试恢复，半写文件隔离保存。

恢复保证从日志成功落盘后开始；供应商响应到日志落盘之间的进程中断、磁盘与数据库同时不可写、持久化卷丢失仍可能留下未知用量，不能视为供应商账单的完整替代。

## 失败回退

迁移失败会阻止应用就绪；先查看日志，排除配置/权限问题。已完成升级时，**不要把旧应用直接接到新 schema**。回退应使用升级前的镜像、数据库备份和应用数据卷快照。

在独立目录/新的 Compose 项目中恢复，保留原实例供排查：

1. 使用原版 `compose.yaml` 与原 `.env`，设置旧应用版本，启动 `db cache`。
2. 把 `database.dump` 复制到这套新数据库容器，用 `pg_restore --single-transaction --exit-on-error --clean --if-exists --no-owner --no-privileges` 恢复到新库。
3. 将 `data.tar.gz` 解压到这套实例的**新**应用数据卷，保留原属主及 `master.key` 的权限；不要覆盖正在运行的目录。
4. 启动旧版 `app worker`，验证登录、原文档/工作项、附件、令牌和模型配置；通过后再切换反向代理。恢复期间不要让两个实例同时接收业务写入或发送外部通知。

仓库提供 `scripts/accept-image-upgrade.mjs`，用本地已有 0.4.1 镜像与显式候选做随机 Compose 项目演练，核对成员/角色、模板、工作流、需求/文档、真实上传附件、令牌、密钥和历史模型记录，再将备份恢复到另一套新卷旧版实例。历史模型记录是存量夹具，不会调用供应商。只清理自己创建的容器与卷；每次运行的备份、失败诊断和清理回执保留在独立本机目录，不覆盖前次记录。

## 数据导出与实例备份

工作项 CSV 和项目 PDF 报告用于查看或带走相应数据，不包含完整实例结构、账号、模板、附件与密钥。CSV 按当前权限和筛选导出；PDF 按未删除工作项和工作流终态统计，不能代替系统备份，也不承诺可无损导入其他产品。

完整实例恢复使用系统备份或上述停写数据库与数据卷备份。系统备份的 full/safe 凭据模式和口令必须按界面说明选择；safe 恢复后可能需要重新配置凭据。保存恢复所需口令，并在另一套实例验证附件、权限和模型历史后再切换。对象存储附件还需独立保存远端对象。

## 源码运维工具

需要 Node.js 24 与安装好的项目依赖。`scripts/backup.ts` 生成数据库 custom dump、完整数据目录归档和 SHA-256 清单；`scripts/restore.ts` 接受这一格式。上述手工 Compose 备份是另一种归档布局，应按手工步骤恢复，不能混用。

```bash
# DATABASE_URL / DATA_DIR 由自己的运维环境提供；停止 app/worker 后执行
node scripts/backup.ts --out /safe-backups
# 显式指定一个不同的目标数据库和新的空数据目录
RESTORE_DATABASE_URL='postgres://user:password@host:5432/new_database' \
  node scripts/restore.ts --backup /safe-backups/feronavi-backup-TIMESTAMP-ID --data-dir /new-data
```

数据库客户端可用本机 `pg_dump`/`pg_restore`，或设置 `PG_CONTAINER` 使用指定 PostgreSQL 容器内工具。容器模式会连接该容器自己的 `127.0.0.1:5432`，请确保容器与目标库一致。

恢复在数据库写入前校验清单、全部文件哈希，并把附件解包到暂存目录。数据库恢复使用事务；成功后才切换数据目录。非空目标目录默认拒绝；显式 `--force` 会保留原目录为 `.before-restore-*` 后整体替换。数据库与文件系统之间没有分布式事务：若数据库恢复成功但目录切换失败，工具会报错并保留已验证的暂存数据，此时不要启动服务，先完成目录切换。

## 本地复验

使用专用、允许创建临时数据库的 `TEST_DATABASE_ADMIN_URL`，不要指向生产管理账号。验收 runner 会创建随机数据库并在退出时清理。

```bash
npm run test:product-upgrade
PG_CONTAINER=your-test-postgres npm run test:upgrade-restore
npm run test:system-backup-full
DEPLOY_IMAGE=your-local-candidate node scripts/accept-image-upgrade.mjs
```

本地演练证明指定环境与构建的行为；它不替代你部署环境的备份，也不代表 GitHub CI、远端部署或包仓库已经发布成功。
