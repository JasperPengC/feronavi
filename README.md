<a id="top"></a>

<div align="center">
  <img src="public/brand/feronavi-icon.svg" alt="Feronavi" width="64" height="64" />
  <h1>Feronavi</h1>
  <h3>把目标交给 Agent，把决定留给团队。</h3>
  <p><strong>Code Mode 驱动的开源项目协作平台。</strong><br />让 Agent 用代码串联项目查询、数据汇总与变更计划，<br />让团队在同一个空间完成协作、确认与交付。</p>
  <p>
    <a href="#code-mode"><img src="https://img.shields.io/badge/Code_Mode-v1-4f6bed?style=flat" alt="Code Mode v1" /></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-526178?style=flat" alt="许可证：AGPL-3.0-only" /></a>
    <a href="#mcp"><img src="https://img.shields.io/badge/MCP-Server-4f6bed?style=flat" alt="完整 MCP Server" /></a>
    <a href="#rag"><img src="https://img.shields.io/badge/RAG-Built--in-247a73?style=flat" alt="内置 RAG 助手" /></a>
    <a href="#collaboration"><img src="https://img.shields.io/badge/CRDT-Collaboration-7861a8?style=flat" alt="CRDT 多人文档协作" /></a>
    <a href="#get-started"><img src="https://img.shields.io/badge/deploy-Self--hosted-526178?style=flat" alt="支持自托管部署" /></a>
  </p>
  <p>
    <strong><a href="#code-mode">看看 Code Mode 如何工作</a></strong> ·
    <strong><a href="#get-started">开始部署</a></strong> ·
    <a href="#mcp">连接 Agent</a> ·
    <a href="https://feronavi.com/zh/">官网</a> ·
    <a href="https://feronavi.com/zh/docs/overview/">使用文档</a> ·
    <a href="CHANGELOG.md">变更日志</a> ·
    <a href="#feedback">反馈</a>
  </p>
  <p><strong>简体中文</strong> / <a href="README.en.md">English</a></p>
  <p><strong>数百项业务能力</strong> · <strong>3 个 Code Mode 入口</strong> · <strong>修改前完整确认</strong></p>
</div>

<a id="overview"></a>

## 从一句任务，到可核验的项目结果

“查进度、找风险、整理方案、调整任务”可以成为一段连贯的工作。Feronavi 把需求、工作项、迭代、文档与发布放在同一个空间，让 Agent 带着项目上下文推进任务，让团队掌握修改与交付的决定。

| 核心能力 | 带来的改变 |
| --- | --- |
| **Code Mode** | Agent 按需发现能力，用代码组织多次查询与数据处理，生成待确认的变更计划 |
| **内置 RAG 助手** | 跨项目检索知识，结合当前业务回答，引用可回到原文 |
| **多人实时协作** | 一起编辑文档、自动合并修改，短时断网后恢复同步 |
| **独立 AI 调用统计** | 按模型、来源与时间查看平台模型调用，保留历史用量与配置快照 |
| **自主部署与接入** | 数据留在自己的环境，模型与身份体系由团队选择 |

<a id="first-work"></a>

## 0.5.0：先跑通一项真实工作

个人可以从自己的项目和首个任务开始，团队可以从成员分工开始。工作台和全部项目提供可跳过、可重新打开的首次使用引导；步骤依据可读的实际数据显示，读不到时保留未知状态。

两份有限只读示例帮助建立起点，自定义模板继续可用。模板可能部分完成：先进入已创建项目核对成功项和失败项，结果未知时先回读，避免重复建项目。没有模型也可以创建项目、任务、文档和测试记录。

从已有工具带数据进来时，上传 CSV/XLSX，选择来源并显式应用建议，再编辑字段、人员、枚举、默认类型和外部 ID 映射。人员来自目标项目成员；非法值在试运行中按行报告。任何影响结果的修改都要求重新试运行，确认损失范围后才导入。回滚会保留后来修改或没有安全基线的事项，并分别报告实际结果；这不是第三方 API 直连或无损迁移承诺。

助手提供个人推进、团队交接、知识依据三条任务草稿；点击只填输入框，保持已选择项目和调用模式。你发送后先读取依据，再核对建议或完整计划、确认写入，最后打开对象回读。可从界面继续，也可由 MCP 或 CLI 处理它们支持的同一对象。

CSV 与 PDF 报告用于带走相应数据；完整实例恢复需要数据库、数据卷、密钥与附件；加密系统迁移包还需要迁移口令，见[导出、备份与升级说明](UPGRADING.md)。

<a id="code-mode"></a>

## Code Mode：数百项业务能力，3 个工具入口

**把查询和数据处理写成代码，在服务端完成，再把所需结果交给模型。** Agent 按任务发现当前身份可用的业务能力，在沙箱内组织多次读取、筛选与聚合；涉及修改时，先生成完整变更计划。

从任务、迭代到文档、测试与发布，通过三个入口按需组合受支持的业务能力，让多步工作有一个连贯的执行流程。

例如，把一次迭代检查交给 Agent：

> 检查当前迭代的未完成工作，按负责人汇总并找出逾期项。先给我处理方案；确认后更新指派与状态，最后核对结果。

| 入口 | Agent 做什么 | 你得到什么 |
| --- | --- | --- |
| **`code.search`** | 按任务查找业务能力，获取准确的参数与返回结构 | 从当前有权访问的能力中选择所需工具 |
| **`code.execute`** | 在沙箱中运行 JavaScript，读取、汇总数据并准备变更计划 | 任务结果、执行依据，以及等待确认的完整修改内容 |
| **`code.commit`** | 用户确认计划后，提交固定步骤并重新检查权限 | 执行回执，可继续回读业务数据核对结果 |

- **中间数据在执行端处理。** 分页读取、筛选、分组、去重可以在脚本内完成，让返回内容聚焦任务所需的结果。
- **修改前，先看完整计划。** 创建任务、调整负责人、更新状态等操作先列出具体步骤和字段，再按确认的计划执行。
- **执行后，有据可查。** 保留服务端执行事实，部分完成、失败或未知结果按实际状态呈现，便于核对与恢复。

[**连接 Agent，体验 Code Mode →**](#mcp) · [**查看执行机制、示例与边界 →**](CODE_MODE.md)

<details>
<summary>Code Mode 和 Tools 怎么选？</summary>

| 使用入口 | 默认模式 | 选择方式 |
| --- | --- | --- |
| 外部 MCP / npm stdio 桥接 | **Code Mode** | 按任务发现能力并用代码组织多步工作；需要传统工具时显式选择 Tools |
| 内置知识助手 / RAG | **Tools** | 直接进行检索与日常问答；多步任务可手动选择 Code Mode，并新建会话 |

Code Mode 将数据处理放到执行端，实际 Token 用量与耗时取决于模型、任务和数据量。模式由配置或用户选择，不会按提问内容自动切换。外部客户端须展示完整计划并取得用户确认后再提交；两种模式都受相同的业务权限约束。

</details>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/01-workbench-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/10-workbench-light.png" />
  <img src="docs/screenshots/10-workbench-light.png" alt="Feronavi 工作台，集中展示项目、工作项与团队进展" width="100%" />
</picture>

<p align="center"><sub>团队与 Agent 共用的项目空间 · 真实界面 · 演示数据 · <a href="#more-views">更多界面&nbsp;→</a></sub></p>

<a id="mcp"></a>

## 接上你的 Agent，带着项目上下文开始工作

通过 **Streamable HTTP 或 stdio**，让 Codex、Claude Desktop、Cursor、VS Code 等支持 MCP 的客户端接入。外部 MCP 的 Code 入口是 `/api/v1/mcp/code`，配套 `feronavi-mcp@0.2.0` 桥接包默认使用 Code Mode；传统 Tools 入口 `/api/v1/mcp` 继续可用。

Agent 可以创建工作项、调整指派与状态、维护文档、管理迭代和版本，并回读核验执行结果。平台界面、内置助手与 MCP 共用业务服务、权限和审计规则，操作受账号权限与令牌范围约束。

[**MCP 接入指南 →**](https://feronavi.com/zh/docs/mcp/) · [**客户端配置示例 →**](packages/feronavi-mcp/README.md)

## CLI：在终端和脚本中使用项目能力

**0.4.1 新增独立 `feronavi-cli@0.1.0`。** 用 `feronavi` 查询项目和任务、检索文档、导出迭代汇总及读取发布核验结果。CLI 通过现有 Code Mode v1 接入，协议兼容平台 0.4.0；项目白名单令牌需要 0.4.1 的身份复核修复，见 [兼容性说明](CLI.md)。创建和更新任务先生成计划，展示完整内容并由终端用户确认后提交。

`--json` 提供结构化结果，退出码区分参数、认证、网络和未完成状态，便于接入脚本。安装 CLI：`npm install -g feronavi-cli@0.1.0`（Node.js 20 或更高版本）。

[**CLI 安装、命令与三条工作流程 →**](CLI.md) · [**独立包说明 →**](packages/feronavi-cli/README.md)

<a id="rag"></a>

## 内置 RAG，让项目知识随问随用

**让积累下来的文档，成为此刻用得上的答案。** 独立助手支持跨项目对话，也可以聚焦指定项目；检索项目文档，查询实时业务信息，把知识依据与当前进展带入同一次对话。

> 这个需求当时为什么这样设计？结合方案文档和当前迭代，帮我整理本次上线的风险，并注明依据。

- **答案有出处**：引用可回到原文，检索范围遵循项目权限和文档访问规则。
- **对话够顺手**：流式输出、Markdown、Mermaid 图表，多会话按账号保存在服务端。
- **分析能落地**：查询分析直接执行，业务修改先展示操作内容，确认后执行并核验结果。

配置兼容的聊天模型与嵌入模型后，即可使用知识助手；检索与问答也通过 MCP 和公共 API 开放给外部应用。

<a id="rag-integration"></a>

<details>
<summary>接入 RAG：模型配置、MCP 与 API</summary>

1. **在平台内使用**：按[知识助手使用指南](https://feronavi.com/zh/docs/assistant/)配置聊天模型与嵌入模型，发布需要检索的项目文档并确认索引完成，再到知识助手选择项目范围提问。
2. **通过 Agent 使用**：按 [MCP 接入说明](https://feronavi.com/zh/docs/mcp/)连接实例，使用 `rag.projects` 查看可访问项目、`rag.search` 检索资料、`rag.chat` 获取带引用的回答。
3. **接入自己的应用**：从实例的 `GET /api/v1/openapi.json` 获取 OpenAPI 3.1 描述。使用平台 API 令牌进行 Bearer 认证，通过 `POST /api/v1/rag/search` 检索、`POST /api/v1/rag/chat` 问答；请求与响应结构、会话及流式接口见该描述。

OpenAPI 描述覆盖 RAG 公共 API。检索与引用遵循当前身份、令牌项目范围和文档权限。

</details>

<a id="ai-usage"></a>

## AI 用了多少，换过什么模型，都有记录

**独立的调用记录与统计，让模型使用情况看得见。** 平台发起的模型请求按调用时的模型与配置版本记录，切换模型后仍能追溯历史。

- **看趋势，也看单次调用**：按时间、模型、来源和状态筛选，查看 Token 用量与耗时。
- **故障之后继续核对**：支持用量持久化补记；供应商未返回的用量标记为未知。
- **知识索引稳妥切换**：更换向量模型先预览影响、再次确认，重建成功后切换；失败保留原配置与索引。

外部 MCP 客户端自行发起的模型请求，由对应客户端统计。

<a id="collaboration"></a>

## 同一份文档，一起写；同一个项目，一起推进

一起完善方案、记录讨论、准备交付手册，也让 Agent 同时整理工作项、推进迭代。

- **多人一起写**：同时编辑项目文档，修改自动合并，历史版本可查看、可回滚。
- **断网后接着写**：已加载的文档可以在短时断网时继续编辑，修改暂存在当前浏览器，恢复连接后同步合并。
- **人与 Agent 一起推进**：业务修改遵循同一套权限和版本规则；出现冲突时，明确反馈，供操作者核对最新状态后重试。
- **进展自动到达**：业务变更和站内通知自动更新，跨标签、跨服务实例同步。

<details>
<summary>了解协作机制与离线条件</summary>

文档正文使用 Yjs CRDT 合并并发编辑。工作项、排期、审批等结构化业务通过版本校验、幂等执行、事务和提交后事件协同；同步与通知遵循各自的访问权限。

文档首次打开需要联网。离线修改暂存在当前浏览器；关闭页面后的恢复依赖站点本地存储可用，浏览器同时禁用 IndexedDB 和 localStorage 时无法保留这些记录。

</details>

## 为完整的交付节奏而设计

从今天要完成的任务，到下一次要发布的版本，每一步都有对应的工作视图。

| 工作环节 | 平台能力 |
| --- | --- |
| **收集与拆解** | 产品归属、需求正文版本与变更影响；任务/子任务拆分，保留讨论与附件 |
| **计划与推进** | 里程碑、迭代、版本；看板、表格、日历与时间线 |
| **测试与交付** | 用例版本、测试计划、失败转缺陷与复测；PR/CI/构建证据、发布门禁与反馈 |
| **沉淀与交接** | 多人文档编辑、断网恢复、目录、版本历史、权限与回滚 |
| **规则与协作** | 自定义工作流、审批、自动化、SLA 与站内通知 |
| **洞察与统筹** | 个人工作台、燃尽图、累积流、项目集与审计记录 |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/04-wiki-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="docs/screenshots/11-wiki-light.png" />
  <img src="docs/screenshots/11-wiki-light.png" alt="Feronavi 项目产品手册，展示文档目录、正文与表格" width="100%" />
</picture>

## 能力，经过实际验证

多人编辑与断网恢复、真实 Codex 的业务操作、Docker 部署与备份恢复，均已有执行验证。相关自动化脚本随源码提供，可在自己的环境中复验。

<details>
<summary>查看验证范围</summary>

- **协作验证**：多人并发编辑、离线恢复、多标签与跨实例同步，以及权限隔离。
- **Agent 验证**：MCP 业务流程、操作确认、幂等执行与写后复读，并已通过真实 Codex 客户端执行验证。
- **部署验证**：Docker 全新安装、服务重启、备份恢复，以及源码与镜像构建产物的一致性。

这些验证针对业务行为和数据一致性；各客户端的任务规划与交互体验取决于其 MCP 支持和所用模型。

</details>

## 源码开放，部署由你掌握

部署在自己的环境中，接入自己的模型和身份体系。角色与数据范围控制访问，OIDC、LDAP / AD、2FA 和 SCIM 2.0 对接团队已有账号管理方式。

中文与英文、浅色与深色主题适配日常使用；邮件、IM、Webhook 和第三方集成按需配置。

<a id="get-started"></a>

## 开始使用

以下 Docker 安装说明对应 **0.5.0**；下载安装前先确认目标版本产物已正式发布。独立命令行客户端见 [CLI 指南](CLI.md)。正式镜像、源码包及配套 CLI、MCP 桥接包以[版本发布页](https://github.com/JasperPengC/feronavi/releases/tag/v0.5.0)提供的产物为准。

准备好 Docker Compose，下载编排文件即可启动一个新实例，无需安装 Node.js 或编译源码：

```bash
mkdir feronavi && cd feronavi
curl -fL https://raw.githubusercontent.com/JasperPengC/feronavi/v0.5.0/compose.yaml -o compose.yaml

# 首次安装：生成本地数据库密码
(umask 077; test -e .env || echo "DB_PASSWORD=$(openssl rand -hex 24)" > .env)

docker compose pull
docker compose up -d --wait
docker compose ps
```

启动后打开 [http://127.0.0.1:3000/setup](http://127.0.0.1:3000/setup)，按向导创建组织和管理员。

当前源码还提供固定版本引导安装。安装用户需要 Bash、Docker Engine 和 Compose，无需 Node.js。先在源码根目录检查，再确认安装到新的空目录：

```bash
bash scripts/install.sh check --directory "$PWD/feronavi-install" --version 0.5.0 --compose-file compose.yaml
bash scripts/install.sh install --directory "$PWD/feronavi-install" --version 0.5.0 --compose-file compose.yaml
# 失败后保留配置，并读取该安装项目的有限诊断
bash scripts/install.sh diagnose --directory "$PWD/feronavi-install"
```

引导入口接受 Linux amd64 和 ARM64（aarch64），默认绑定 `127.0.0.1:3000`，可用 `--port` 改端口；只有 app、worker、db、cache 全部健康才报告成功。脚本不安装 Docker，不覆盖非空目录，不自动升级或删除数据卷。固定版本安装附件包含脚本、Compose、`manifest.json` 和 `SHA256SUMS`，使用前先校验；附件是否已发布以正式发布页清单为准。已有手工 Compose 安装继续按原项目名执行 `docker compose ps`，升级与恢复见 [UPGRADING.md](UPGRADING.md)。

引导安装已在 Linux amd64 容器连接 Docker Engine 的环境完成实装核验；原生全新 Linux 宿主机尚未完成独立验收。解包安装附件后运行 `sha256sum -c SHA256SUMS`，再从附件目录运行 `bash install.sh check` 和 `bash install.sh install`。

0.4.1 的邮件密码找回同时要求邮件配置和管理员保存的公开 MCP 地址（`mcp.publicUrl`）。请在 MCP 接入设置中保存反向代理后的完整地址；找回邮件使用该地址的 origin，不采用请求的 Host 或转发头。缺少有效公开地址时，登录页不提供邮件找回入口。更换 AI 模型服务地址时，也需要重新提供对应服务的 API Key。

上述命令拉取应用 `ghcr.io/feronavi/feronavi-app:0.5.0` 与数据库 `ghcr.io/feronavi/feronavi-db:16-0.2.2`，缓存镜像为 `ghcr.io/feronavi/feronavi-cache:8-0.1.1`，在官方 Valkey 8 上安装系统安全更新；配套 MCP 桥接包为 `feronavi-mcp@0.2.0`。0.5.0 的目标镜像平台为 **Linux amd64 / arm64**，不含32位ARM；实际已完成的验收范围以正式发布说明为准。0.5.0 升级、备份及回退见[升级说明](UPGRADING.md)，执行前请先确认目标产物已经正式发布。

给团队开放访问前，请按[生产部署指南](https://feronavi.com/zh/docs/deployment/)配置 HTTPS 反向代理；升级已有实例前，请按[备份与升级指南](https://feronavi.com/zh/docs/operations/)备份数据库和数据卷，并核对数据库镜像的迁移要求。远程服务器的首次访问和启动排查见[快速开始](https://feronavi.com/zh/docs/quick-start/)。

<details>
<summary>从源码构建</summary>

需要体验或修改当前源码时，可单独克隆主分支并构建：

```bash
git clone --branch main --depth 1 https://github.com/JasperPengC/feronavi.git feronavi-source
cd feronavi-source
(umask 077; test -e .env || echo "DB_PASSWORD=$(openssl rand -hex 24)" > .env)
docker compose -f compose.yaml -f compose.source.yaml up -d --build --wait
```

首次构建会编译数据库扩展，需要一些时间。已有实例请继续使用原有目录、项目名和数据卷；版本升级时可在 `.env` 中显式设置 `FERONAVI_VERSION` 与 `FERONAVI_DB_VERSION`。

</details>

第一次使用，可以从这三步开始：

1. 创建项目、邀请成员，把第一项需求拆成可执行的工作项。
2. 发布一篇项目文档，按[知识助手使用指南](https://feronavi.com/zh/docs/assistant/)完成模型配置与索引，再让知识助手回答一个需要引用资料的问题。
3. 创建 API 令牌，按 [MCP 接入说明](https://feronavi.com/zh/docs/mcp/)连接 Agent，让它检查项目进展并给出下一步建议。

<a id="documentation"></a>

## 接入与帮助

[使用文档](https://feronavi.com/zh/docs/overview/)覆盖安装、日常协作、Agent 接入与运维，可按当前目标直接阅读：

| 我想要…… | 从这里开始 |
| --- | --- |
| **安装新实例** | [快速开始与首次配置](https://feronavi.com/zh/docs/quick-start/) |
| **给团队开放访问** | [生产部署与反向代理](https://feronavi.com/zh/docs/deployment/) |
| **管理项目与任务** | [项目与计划](https://feronavi.com/zh/docs/projects/) · [工作项与视图](https://feronavi.com/zh/docs/work-items/) |
| **编写与协作文档** | [项目文档](https://feronavi.com/zh/docs/documents/) |
| **连接 Agent** | [MCP 客户端配置与接入](https://feronavi.com/zh/docs/mcp/) |
| **了解 Code Mode** | [三工具执行流程](#code-mode) · [执行机制与兼容说明](CODE_MODE.md) |
| **使用知识助手** | [模型配置、检索与对话](https://feronavi.com/zh/docs/assistant/) |
| **管理成员与权限** | [权限与身份](https://feronavi.com/zh/docs/permissions/) |
| **备份或升级实例** | [备份、迁移与升级](https://feronavi.com/zh/docs/operations/) |
| **排查使用问题** | [常见问题](https://feronavi.com/zh/docs/faq/) |
| **报告安全问题** | [安全报告说明](SECURITY.md) |

开发接入可继续查看 [RAG 工具与公共 API](#rag-integration)，以及 [MCP stdio 桥接包说明](packages/feronavi-mcp/README.md)。

<a id="more-views"></a>

## 更多界面

<details>
<summary>展开查看项目概览、洞察、时间线与主题预览</summary>

| 项目与交付 | 工作区与外观 |
| --- | --- |
| [工作看板](docs/screenshots/03-board.png) | [知识助手](docs/screenshots/12-assistant.png) |
| [项目概览](docs/screenshots/02-project-overview.png) | [全部项目](docs/screenshots/09-projects.png) |
| [迭代洞察](docs/screenshots/05-insights.png) | [个人偏好](docs/screenshots/07-settings.png) |
| [交付时间线](docs/screenshots/08-timeline.png) | [登录页面](docs/screenshots/06-login.png) |
| [深色工作台](docs/screenshots/01-workbench-dark.png) | [深色文档](docs/screenshots/04-wiki-dark.png) |

截图来自独立演示环境，使用虚构团队与业务数据。透明背景搭配自绘无品牌外框，正文截图随明暗主题切换。

</details>

<a id="acknowledgments"></a>

## 致谢

感谢以下支持方为 Feronavi 的开发提供模型 API 服务与额度支持。

### 友情赞助

- [Xlinks](https://api.xlinks.site/)

### LINUX DO 社区公益支持

- [Agent Router](https://agentrouter.org/)
- [Any Router](https://anyrouter.top/)
- [千刀佬](https://linux.do/u/andrew-hh)

*以上排名不分先后。*

## 社区

本项目在 [LINUX DO](https://linux.do) 社区推广。

<a id="feedback"></a>

## 反馈与许可

欢迎通过仓库 Issue 反馈问题和建议。项目由维护者独立开发和维护，目前不接收 Pull Request。安全漏洞请按[安全报告说明](SECURITY.md)联系，避免在公开 Issue 中披露细节。

Feronavi 使用 [AGPL-3.0-only](LICENSE) 许可证。

[返回顶部 ↑](#top)
