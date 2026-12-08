<div align="center">

# Feronavi

### 把目标交给 Agent，把决定留给团队。

**Code Mode 驱动的开源项目协作平台。** 让 Agent 用代码串联项目查询、数据汇总与变更计划，让团队在同一个空间完成协作、确认与交付。

[![Code Mode](https://img.shields.io/badge/Code_Mode-v1-4f6bed)](https://github.com/JasperPengC/feronavi#code-mode)
[![License](https://img.shields.io/badge/license-AGPL--3.0-blue)](https://github.com/JasperPengC/feronavi/blob/main/LICENSE)
[![Container](https://img.shields.io/badge/GHCR-0.5.0-2496ED?logo=docker&logoColor=white)](https://github.com/orgs/feronavi/packages/container/package/feronavi-app)
[![MCP](https://img.shields.io/badge/MCP-Server-5B6EE1)](https://github.com/JasperPengC/feronavi/tree/main/packages/feronavi-mcp)
[![RAG](https://img.shields.io/badge/RAG-Built--in-168B78)](https://github.com/JasperPengC/feronavi#rag)
[![CRDT](https://img.shields.io/badge/CRDT-Real--time%20docs-805AD5)](https://github.com/JasperPengC/feronavi#collaboration)

[了解 Code Mode](https://github.com/JasperPengC/feronavi#code-mode) ·
[快速开始](https://github.com/JasperPengC/feronavi#get-started) ·
[MCP 接入](https://github.com/JasperPengC/feronavi/tree/main/packages/feronavi-mcp) ·
[使用文档](https://feronavi.com/zh/docs/overview/) ·
[变更日志](https://github.com/JasperPengC/feronavi/blob/main/CHANGELOG.md) ·
[正式版本](https://github.com/JasperPengC/feronavi/releases)

</div>

## 数百项业务能力，3 个 Code Mode 入口

从任务、迭代到文档、测试与发布，按当前权限发现并组合 Code Mode 支持的业务能力。

> 检查当前迭代的未完成工作，按负责人汇总并找出逾期项。先给我处理方案；确认后更新指派与状态，最后核对结果。

通过 Code Mode，Agent 可以把这个目标组织为代码与待确认的变更计划：

| 入口 | 能力 |
| --- | --- |
| **`code.search`** | 按任务发现当前有权访问的业务能力与准确契约 |
| **`code.execute`** | 在沙箱中组织查询、筛选和聚合，返回所需结果并准备完整变更计划 |
| **`code.commit`** | 用户确认后提交固定步骤，复核权限并保留执行回执 |

**中间数据在服务端处理，修改前看完整计划，执行后有据可查。** 外部 MCP 和 stdio 默认 Code Mode，内置 RAG 默认 Tools；实际 Token 用量与耗时取决于模型和任务。

[查看 Code Mode 机制与示例 →](https://github.com/JasperPengC/feronavi/blob/main/CODE_MODE.md)

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/JasperPengC/feronavi/main/docs/screenshots/01-workbench-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="https://raw.githubusercontent.com/JasperPengC/feronavi/main/docs/screenshots/10-workbench-light.png" />
  <img src="https://raw.githubusercontent.com/JasperPengC/feronavi/main/docs/screenshots/10-workbench-light.png" alt="Feronavi project workspace" width="100%" />
</picture>

## 一个工作空间，连接团队与 Agent

- **项目交付：**在一个自托管平台内管理需求、工作项、迭代、发布和项目知识。
- **Code Mode：**按需发现能力、代码组合执行、完整计划确认，让 Agent 带着真实项目上下文推进工作。
- **内置 RAG：**支持跨项目检索，也支持限定项目范围对话，回答带有来源引用。
- **AI 调用统计：**按模型、来源、状态和时间查看平台发起的模型调用与 Token 用量，历史记录保留调用时的模型快照。
- **完整 MCP Server：**兼容的 Agent 可以发现工具、读取项目上下文、执行权限校验后的操作，并复读核验结果。
- **CRDT 协同文档：**多人实时编辑，自动合并并在短暂断线后恢复本地变更。
- **开放接口：**通过版本化 OpenAPI 接口和 MCP 客户端接入现有自动化体系。
- **0.5.0 首次使用：**按个人任务、团队交接或知识查证路线完成一项真实工作；模板、CSV 预检、操作回读和验收记录保留明确结果。

## 快速部署

使用 Docker Compose 安装 **0.5.0**。无需安装 Node.js 工具链或从源码编译；安装产物见[版本发布页](https://github.com/JasperPengC/feronavi/releases/tag/v0.5.0)。

```bash
mkdir feronavi && cd feronavi
curl -fL https://raw.githubusercontent.com/JasperPengC/feronavi/v0.5.0/compose.yaml -o compose.yaml
(umask 077; test -e .env || echo "DB_PASSWORD=$(openssl rand -hex 24)" > .env)
docker compose pull
docker compose up -d --wait
```

访问 `http://127.0.0.1:3000/setup` 创建首个组织和管理员。本版支持 `linux/amd64` 和 `linux/arm64`（不含32位ARM），两种架构均由原生 Linux runner 构建并验收；镜像摘要及验收记录见正式发布清单。

**容器镜像：**[`feronavi-app:0.5.0`](https://github.com/orgs/feronavi/packages/container/package/feronavi-app) · [`feronavi-db:16-0.2.2`](https://github.com/orgs/feronavi/packages/container/package/feronavi-db) · [`feronavi-cache:8-0.1.1`](https://github.com/orgs/feronavi/packages/container/package/feronavi-cache)

也可下载 [0.5.0 发布页](https://github.com/JasperPengC/feronavi/releases/tag/v0.5.0)的安装附件，解包后先运行 `sha256sum -c SHA256SUMS`，再执行 `bash install.sh check` 和 `bash install.sh install`。安装脚本会检查环境并生成独立 Compose 配置；完整备份恢复、升级与反向代理见[部署指南](https://feronavi.com/zh/docs/deployment/)。

缓存采用 `ghcr.io/feronavi/feronavi-cache:8-0.1.1`（官方 Valkey 8 加系统安全更新），由 Compose 作为独立 `cache` 服务启动；应用与 worker 共用应用镜像，数据库镜像内不打包 Valkey。

命令行客户端为 `feronavi-cli@0.1.0`，使用 `npm install -g feronavi-cli@0.1.0` 安装（Node.js 20 或更高版本）；项目查询、任务计划和核验用法见 [CLI 指南](https://github.com/JasperPengC/feronavi/blob/main/CLI.md)。

配套 MCP 桥接包为 `feronavi-mcp@0.2.0`，工具定义与权限来自服务端。新接入默认使用 Code Mode，内置 RAG 默认使用传统 Tools，可按任务选择模式。

准备升级到 0.5.0 时，请先确认目标产物已发布，再阅读[升级说明](https://github.com/JasperPengC/feronavi/blob/main/UPGRADING.md)。配置、MCP 客户端和 API 说明请参阅[产品介绍与部署指南](https://github.com/JasperPengC/feronavi)。

## 社区

本项目在 [LINUX DO](https://linux.do) 社区推广。

---

### 立即开始

使用 GHCR 预构建镜像和 Docker Compose 开箱部署，无需安装 Node.js 或本地编译工具链。

[查看产品 README 与部署说明](https://github.com/JasperPengC/feronavi#top) ·
[了解 Code Mode](https://github.com/JasperPengC/feronavi#code-mode) ·
[MCP 接入指南](https://github.com/JasperPengC/feronavi/tree/main/packages/feronavi-mcp)
