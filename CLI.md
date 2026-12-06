# Feronavi CLI

[English](CLI.en.md) · [项目说明](README.md) · [Code Mode](CODE_MODE.md)

0.4.1 提供独立 `feronavi-cli@0.1.0`，命令名 `feronavi`。它兼容平台 0.4.0 的 Code Mode v1 协议，让开发者、脚本和 Agent 直接使用项目能力。业务权限、令牌范围、计划、乐观锁和回执仍由同一服务端处理。

平台 0.4.0 对项目白名单令牌存在身份读取复核缺陷，会影响登录、身份查询和 `--assignee me`。使用项目白名单令牌时，需要 0.4.1 或已包含该修复的实例；应升级实例，保留原有令牌范围。

## 安装

需要 Node.js 20 或更高版本。安装固定版本：

```bash
npm install -g feronavi-cli@0.1.0
feronavi --version
feronavi --help
```

开发者可在源码目录用 `node packages/feronavi-cli/bin/feronavi.mjs` 替代 `feronavi`。也可从 0.4.1 发布页下载 `feronavi-cli-0.1.0.tgz`，核对 SHA256 后使用 `npm install -g /absolute/path/feronavi-cli-0.1.0.tgz` 安装。平台镜像安装入口对应 0.5.0；下载前确认目标产物正式发布，见 README；CLI 包和平台独立编号。

## 配置实例与身份

在平台 API 令牌页面创建适当范围的令牌。普通查询、任务操作不需要配置聊天模型；知识检索沿用服务端向量/关键词模式。

```bash
export FERONAVI_URL=https://feronavi.example.com
export FERONAVI_TOKEN=fero_example
feronavi auth status --json
feronavi auth login --project <project-uuid>
```

`auth login` 验证真实身份后保存配置。也可用 `--token-stdin` 从标准输入读取令牌。环境变量可直接用于每次调用；命令行 `--token` 受 shell 历史和进程列表影响，通常使用环境变量或标准输入。

配置默认在 `${XDG_CONFIG_HOME:-~/.config}/feronavi/config.json`，也可通过 `FERONAVI_CONFIG` 指定。保存目录权限 0700、文件 0600；明文令牌属于本机凭据，CLI 输出不会显示它。`auth logout` 清除本地保存令牌；若要撤销服务端权限，在平台吊销令牌。

参数优先于环境变量，环境变量优先于保存配置。`--url` 是实例根地址，`--endpoint` 是完整 Code MCP 地址，同一来源二选一。反代路径保留，例如 `--url https://example.com/feronavi` 访问 `/feronavi/api/v1/mcp/code`。只连接支持 Code Mode v1 的实例，握手不兼容时明确失败。

## 常用命令

项目范围通过 `--project <uuid>` 或登录保存的默认项目设置；`--assignee me` 由服务端真实身份解析。

| 命令                                                            | 用途                                             |
| --------------------------------------------------------------- | ------------------------------------------------ |
| `auth login/status/logout`                                      | 保存配置、检查身份、清理本地令牌                 |
| `project list` / `project get <id>` / `project members <id>`    | 项目与成员查询                                   |
| `work-item list --assignee me`                                  | 我的工作项，支持状态、类型、计划关联和关键词筛选 |
| `work-item get <id>`                                            | 工作项详情、当前版本及允许的状态流转             |
| `work-item create --title "任务"`                               | 准备创建计划，默认类型 TASK                      |
| `work-item update <id> --expected-version <n> --title "新标题"` | 按当前版本准备字段更新计划                       |
| `docs list` / `docs get <id>` / `docs search "关键词"`          | 文档、正文与知识检索                             |
| `iteration list` / `iteration report <id>`                      | 迭代列表及分页状态/负责人汇总                    |
| `release list` / `release check <id>`                           | 版本列表及真实发布核验                           |
| `code search "任务查询" --names workitem.get`                   | 发现授权能力与准确契约                           |
| `code execute --file script.js --input-file input.json`         | 执行读取、汇总或准备计划的 JavaScript            |
| `code request <request-id>` / `code cancel <request-id>`        | 查询执行事实或取消尚未开始的步骤                 |
| `plan show <plan-id>`                                           | 读取完整计划与持久回执                           |
| `plan commit <id> --hash <hash> --version <n>`                  | 核对完整计划并由终端用户确认提交                 |

每条命令可用 `--help` 查看参数。默认输出便于阅读；`--json` 在 stdout 输出一份 JSON，错误和确认提示在 stderr。普通查询返回 `{data, execution, facts, plan}`；Code 执行和状态返回服务端原结构，计划提交返回 `{receipt, state}`。

## 流程一：在终端处理自己的任务

```bash
feronavi work-item list --project <project-id> --assignee me --json
feronavi work-item create --project <project-id> --title "补充接口说明" --assignee me --json > plan.json
feronavi plan show <plan-id> --json
feronavi plan commit <plan-id> --hash <plan-hash> --version 1 --json
feronavi work-item get <created-item-id> --json
feronavi work-item update <item-id> --expected-version <current-version> --description-file progress.md --json
```

创建和更新只准备计划，`plan.json` 中的 `plan` 给出 ID、哈希、版本和到期时间。准备成功不表示业务已修改。提交命令从服务端重新读取完整计划，并展示所有步骤、参数和作用范围；输入 `yes` 才提交。stdin 和 stderr 必须是交互终端，Agent 可准备并展示计划，由用户完成提交。计划默认15分钟到期，按保存的哈希/版本执行，不能修改后直接提交。

提交输出中的 `state.steps[].result` 是已核验的业务回执，可取得创建的工作项 ID，再查询详情核对。重复已成功计划返回既有回执，不重新创建。未知、部分成功和审批待处理均不会显示为全部完成。

## 流程二：脚本生成迭代报告

```bash
feronavi iteration report <iteration-id> --project <project-id> --json > iteration-report.json
feronavi release check <release-id> --project <project-id> --json > release-check.json
```

报告包含 `data.total/fetched/complete`、`byStatus` 和 `byAssignee`。每页100项，最多8页，按服务端单次读取限制分批执行；保留各批执行记录和事实。超限时返回已读取数量和 `complete:false`，退出5，脚本必须检查退出码和完整性。多批查询不承诺同一数据库快照。

发布核验 `passed:false` 时，仍输出真实检查项目，退出5；这表示业务门禁尚未满足。脚本中的读取/导出可无人值守，计划提交要求终端用户确认。

## 流程三：Agent 查询并准备进展回写

先用 `code search` 获取本次任务准确契约，准备以下 `progress.js`：

```javascript
const { workItem: item } = await api.call("workitem.get", {
  workItemId: input.id,
});
await api.propose("workitem.update", {
  workItemId: item.id,
  expectedVersion: item.version,
  description: input.description,
});
return { id: item.id, previousVersion: item.version };
```

```bash
feronavi code search "工作项读取和更新" --names workitem.get,workitem.update --json
feronavi code execute --file progress.js --input-file progress-input.json --request-id progress-001 --json
feronavi plan show <plan-id> --json
feronavi plan commit <plan-id> --hash <hash> --version <version> --json
feronavi work-item get <item-id> --json
```

输入 JSON 使用真实工作项 ID 和进展内容：`{"id":"<uuid>","description":"接口验收完成，下一步检查页面"}`。执行的是 JavaScript 函数体，显式 `return` JSON，不能传 TypeScript/模块导入。`api.call` 读取，`api.propose` 准备；用户批准后才提交。模型不能代替用户输入确认。

## 退出码与恢复

| 退出码 | 含义                                             |
| ------ | ------------------------------------------------ |
| 0      | 成功查询、准备计划，或已核验提交                 |
| 1      | 业务错误，例如输入约束或版本冲突                 |
| 2      | 本地参数/配置错误                                |
| 3      | 认证或授权失败                                   |
| 4      | 网络、超时、协议或响应限额错误，执行结果可能未知 |
| 5      | 不完整报告、发布阻塞或提交未全部核验成功         |
| 130    | 中断                                             |

`--timeout` 默认120000毫秒，允许1..600000。错误包含稳定 `error.code` 和可用的 `requestId`，CLI 不自动重试业务请求。超时/失联后，先运行 `code request <request-id>` 和 `plan show <plan-id>` 核对状态；取消只阻止尚未开始的步骤，已经完成的步骤保留。早到取消可阻止随后同 ID 的执行，该执行返回真实 `cancelled` 状态和退出5；主动中断或服务端 `CANCELLED` 错误退出130。

## 与 MCP 的关系

CLI 面向终端命令和固定脚本；MCP Tools 面向直接工具调用；MCP Code 面向能力发现和服务端脚本组合。CLI 内部复用 Code Mode，业务权限和执行结果一致。普通业务命令可以直接运行，Agent 的规划、解释以及知识库模型调用仍按实际请求产生用量；CLI 不承诺固定 Token 节省。

## 继续首项工作

在界面创建或导入任务后，CLI 可在同一项目中读取它们支持的对象。先用 `feronavi auth status --json` 核对身份与默认项目，再查询任务；创建或更新先查看完整计划，确认后回读回执和对象。CLI 不自动接受助手草稿，不替代真人确认。平台 0.5.0 沿用 CLI 0.1.0，包与平台独立编号。
