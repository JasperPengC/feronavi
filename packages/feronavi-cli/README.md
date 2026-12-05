# feronavi-cli

Feronavi 独立命令行客户端，版本 **0.1.0**。Node.js **>=20**，ESM，零运行依赖，AGPL-3.0-only。Code Mode v1 协议兼容平台 0.4.0；可执行名为 `feronavi`。本版本随平台 0.4.1 提供，CLI 与平台独立编号。

平台 0.4.0 存在项目白名单令牌的身份复核问题，可能导致 `auth login`、`auth status` 和 `--assignee me` 被拒绝。项目白名单令牌应使用平台 0.4.1 或包含该修复的实例；优先升级实例，避免扩大令牌范围。

## 安装与认证

安装固定版本（也可从 GitHub 0.4.1 发布页下载 tgz，核对 SHA256 后本地安装）：

```sh
npm install -g feronavi-cli@0.1.0
feronavi --help
feronavi --version
export FERONAVI_URL=http://127.0.0.1:3000
export FERONAVI_TOKEN=fero_your_token
feronavi auth status --json
feronavi auth login --project PROJECT_UUID
```

`auth login` 先验证当前身份，再原子保存凭据。也可使用 `feronavi auth login --url URL --token-stdin`，从标准输入读取令牌。配置位于 `FERONAVI_CONFIG` 或 `${XDG_CONFIG_HOME:-~/.config}/feronavi/config.json`；目录权限 0700、文件权限 0600。`auth logout` 只删除本地保存的凭据；服务端令牌须另行撤销。

参数优先于环境变量，环境变量优先于保存配置。`--url` 与 `--endpoint` 同一来源互斥，显式地址替换整个地址来源。`--url https://host/feronavi` 保留反向代理前缀；`--endpoint` 指定完整 Code MCP 地址。CLI 只连接 Code Mode，不回退普通 Tools。

全局选项：`--url`、`--endpoint`、`--token`、`--project`、`--json`、`--timeout`、`--help`、`--version`。环境变量：`FERONAVI_URL`、`FERONAVI_ENDPOINT`、`FERONAVI_TOKEN`、`FERONAVI_PROJECT`、`FERONAVI_CONFIG`、`FERONAVI_REQUEST_TIMEOUT_MS`。超时为 1..600000 毫秒，默认 120000。

## 命令

- `auth login [--url URL] [--token-stdin] [--project UUID]`、`auth status`、`auth logout`。
- `project list [--page N --page-size N]`、`project get ID`、`project members ID`。
- `work-item list --project UUID [--assignee me|UUID --iteration UUID --release UUID --status KEY --type TYPE --query TEXT --page N --page-size N]`、`work-item get ID`。
- `work-item create --project UUID --title TEXT [--type TASK|REQUIREMENT|DEFECT|SUBTASK --description TEXT|--description-file FILE --priority LEVEL --assignee me|UUID --iteration UUID --release UUID --parent UUID --start-date DATE --due-date DATE --request-id ID]`。
- `work-item update ID --expected-version N [--title TEXT --description TEXT|--description-file FILE --priority LEVEL --iteration UUID --release UUID --start-date DATE --due-date DATE --request-id ID]`。
- `docs list --project UUID`、`docs get ID`、`docs search QUERY --project UUID [--limit 1..20]`。
- `iteration list --project UUID`、`iteration report ID --project UUID`。
- `release list --project UUID`、`release check ID --project UUID`。
- `code search QUERY [--names name1,name2]`、`code execute --file FILE [--input JSON|--input-file FILE --request-id ID]`、`code request ID`、`code cancel ID`。
- `plan show ID`、`plan commit ID --hash HASH --version N [--request-id ID]`。

工作项默认类型 TASK；SUBTASK 须提供真实父项。优先级为 LOWEST、LOW、MEDIUM、HIGH、URGENT；日期为 YYYY-MM-DD。更新须提供乐观锁版本和至少一个更新字段。`me` 通过服务端 whoami 解析成员 ID。

## 写计划与恢复

创建、更新和 Code 脚本的 `api.propose` 只准备计划，退出 0 不表示业务已写入：

```sh
feronavi work-item create --project PROJECT_UUID --title '确认后创建' --json
feronavi plan show PLAN_UUID --json
feronavi plan commit PLAN_UUID --hash PLAN_HASH --version 1 --json
```

提交先读取完整保存计划并核验 ID/hash/version，再向 stderr 展示所有步骤、参数、范围及依赖。stdin 与 stderr 必须都是 TTY，用户输入 `yes` 才发送提交。没有 `--yes` 或非交互确认开关；拒绝、EOF 和中断均不提交。重复提交已成功计划只读取现有状态。只有计划成功且全部步骤 succeeded/verified 才退出 0。

提交输出 `{receipt,state}`，`state.steps[].result.output` 保留真实业务回执。网络失联或超时附带 requestId，读取 `code request ID` 和 `plan show ID` 恢复判断；不要自动重放业务。`code cancel` 只阻止尚未开始的工作，返回真实 `{accepted,prevented,status}`。

Code 文件写 JavaScript 函数体，顶层显式 `return`；数据放在同级 `--input` 或 `--input-file` 中。先用 `code search --names` 取得精确契约，再调用 `api.call(name,input)` 查询或 `api.propose(name,input)` 准备计划。源码上限 32KiB，输入上限 64KiB，响应上限 2MiB。

## 输出、报告与退出码

`--json` 的 stdout 恰好是一份 JSON；诊断、完整计划、确认提示和错误写 stderr。普通命令输出 `{data,execution,facts,plan}`；Code/计划资源保留服务端原始结构。普通分页列表读取成功可退出 0，其原始 `facts.complete` / `execution.incomplete` 仍真实显示单页覆盖情况。

迭代报告先验证项目归属，通过 `project.members` 取得成员名字，在服务端按状态和指派人汇总，去重跨页重复 ID。最多读取 8 页，每页 100 条。首批读取迭代、成员和最多 2 页，后续每批读取成员和最多 3 页，遵守服务端每次最多 4 次读取的限制。报告输出 `{iteration,total,fetched,complete,byStatus,byAssignee}`；`fetched` 为实际读取行数，统计为去重后的数量。超限、重复项、页总数变化或复核事实不一致返回 `complete:false`，退出 5。原始 facts 全部保留，`executions` 数组记录每批请求，`execution` 为最后一批。跨批读取不构成数据库快照或全局事务。

发布门禁未通过时保留真实核验数据，退出 5。错误格式为 `{error:{code,message,requestId?}}`，不输出凭据、上游正文或堆栈。

| 退出码 | 含义                                         |
| ------ | -------------------------------------------- |
| 0      | 成功读取、计划准备或全部核验成功的提交       |
| 1      | 业务错误，例如 VALIDATION / VERSION_CONFLICT |
| 2      | 本地参数、输入文件或配置错误                 |
| 3      | 认证或授权失败                               |
| 4      | 网络、超时、协议或响应超限，结果可能未知     |
| 5      | 报告不完整、门禁阻塞或提交未全部成功         |
| 130    | 中断                                         |

内部入口 `run(argv, {env,stdin,stdout,stderr})` 返回退出码，可供嵌入式调用；可额外传入 AbortSignal `signal`。不会修改进程全局环境。开发验证：`node --test test/*.test.mjs`。
