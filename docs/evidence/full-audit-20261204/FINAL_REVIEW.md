# 全批次最终独立代码审查

审查日期：2026-12-05（Asia/Shanghai）。仓库 `/Users/cuiyupeng/Documents/WorkSpaces/feronavi`，分支 `feat/cli-0.4.1`，基线及当前 HEAD `c887238f1adb223e2428d95ffd68974b242b17b2`。审查对象是该 HEAD 之上的未提交修改：最终快照包含 66 个 tracked 文件改动、14 个新增源码/测试文件。审查遵循 `AGENT_RULES.md` 与 `requesting-code-review` 的独立 reviewer 要求；只写本报告，没有修改产品实现、提交或远程写入。

**结论：本快照可以通过独立代码审阅；没有未闭合的 Critical / Important 问题。** 首轮安全审查发现的三个问题，以及本轮发现的安装 `--empty` 入口回退，均已复核最终实现并闭合。完整浏览器、真实数据库与备份总套件的执行结论由主线程收齐，不以本报告的局部测试结果替代。

## 已闭合的问题

| 严重度 | 问题与位置 | 最终处理与复核 |
| --- | --- | --- |
| P1 | 通用设置路径换 `ai.chatBaseUrl` 后仍可组合旧密钥，`setting.service.ts:85-108` | 同事务持有 `feronavi.ai-effective-config` advisory lock，逐组校验 embedding/chat 地址与密钥；null、空串和掩码仍表示密钥 no-op，孤立旧密钥要求重填；删除配置使用相同锁。首轮隔离单测覆盖该入口，已通过。 |
| P2 | Provider 先读后写可将并发更新后的密钥组合回旧地址，`ai-config.service.ts:125-144` | UPDATE 纳入 id、旧 baseUrl、旧密文条件，null 密文用 IS NULL；零匹配抛 `VERSION_CONFLICT`。真实 PgDialect 的条件生成测试覆盖三种交错，不继续写生效配置。 |
| P2 | chartsheet 使同工作簿正常数据页导入失败，`xlsx.ts:411-442` | 普通与 Strict chartsheet relationship 保留目标存在、数量和去重校验后跳过图表内容；数据工作表继续导入，兼容夹具通过。 |
| P2 | 文档中的两个安装 `--empty` 命令不再启动页面服务，`run-isolated-test.ts:20-24,51-65` | 为 `accept-install-e2e.mjs` / `accept-setup-wizard.mjs` 设置明确安装白名单；它们的 `--empty` 模式重新启动临时服务并跳过手工迁移。普通服务端 `--empty` 仍准备 schema 后交由脚本自行启动。新增隔离 runner 单测覆盖两条文档命令、普通服务端和非安装 accept 入口，已独立通过。 |

第一轮安全审查的详细攻击交错、测试与支持边界已记录在同目录 `security-independent-review.md`。本轮复核的 XLSX / provider 源码 blob 与该报告完全一致，setting 服务只追加了 `mcp.codePublicUrl` 白名单项。

## 产品与事务边界

- 找回邮件只从管理员保存的可信 `mcp.publicUrl` 获取 origin；请求 Host 和代理头不再参与链接生成。缺少或非法可信配置时，在账号查询和令牌签发之前结束。安装向导能力标志使用相同判定。
- SSO 随机 state 各自绑定 HttpOnly/Lax Cookie；回调在兑换授权码之前比较并清理对应 Cookie。服务层仍原子消费 state 并检查有效期，没有看到本轮浏览器绑定的直接绕过。
- AI 临时测试目的地址、embedding 候选配置、provider 持久化与通用设置入口均覆盖“换目的地址必须重填已保存密钥”的要求；已有 DNS 固定与拒绝跳转发送路径保留。
- `TableViewPage.tsx:352` 只在创建成功回调使用 `ignoreBlocker` 打开新条目详情。`WorkItemEditor.tsx:140-147` 在保存与缓存刷新成功后才调用该回调；未保存和保存失败的草稿仍由 `DraftNavigationGuard` 保护。新增测试使用真实 React、Router、Query 与 fetch 替身，检查指定新 ID 的详情、计划/筛选保留、分页/排序重置及取消后输入保留。
- `session.ts` 仅捕获后台 lastSeen 更新失败并记录固定诊断；主鉴权查询失败继续拒绝，不把失败当作已登录。四个新增测试同时验证成功、后台写入失败、无效会话与主查询失败。
- `setting.service.ts:20` 追加 `mcp.codePublicUrl` 后，现有真实 MCP 配置路由可以保存独立 Code 入口。`e2e-mcp.ts:72-96` 保留真实登录/CSRF/权限与服务调用，验证双地址保存、回读、公开发现、非法协议/userinfo/query/fragment 拒绝、只改 Tools 保留 Code、显式清空；没有用前端 mock 掩盖白名单遗漏。
- `platform-changelog.ts` 新增 v0.4.1 的 2026-12-04 记录；CLI 连接配置、业务调用、Code 计划和 JSON 输出在基线的独立 CLI 包中已经存在。CLI 包自身版本 0.1.0 与平台版本是两个发行对象，没有看到版本混用。README 的密码找回与 AI 换址说明与实现一致，dompurify override 与 lockfile 一致。

## 浏览器与服务端测试契约

已逐组检查所有 tracked diff；后续并发追加的 webhook、工作项高级/详情、工作台分组、移动密度、视觉基线、导入记录样式、多实例 Presence 与 MCP 回归也纳入最终审查。**没有发现通过删除实质断言、吞失败或直接放行来制造通过的改动。** 关键证据如下。

| 区域 | 保留或强化的检查 |
| --- | --- |
| 确认弹窗、CRUD、草稿 | 改为具体 dialog/section locator；仍验证确认前记录存在、确认后消失。自定义字段取消放弃后保留草稿，确认放弃后重开为空。functional-closure 的新建详情打开失败仍记录 false，后续回退只用于继续其他检查，最终 false 使退出 1。 |
| 页面与响应式布局 | 现有 modal 的 14px 四角、18px 内容边距、覆盖视口的 scrim、真实键盘 focus-visible、Escape 后焦点恢复均有断言。桌面测试仍检查溢出、重叠、侧栏、菜单和主体居中；工作台同时检查底栏外框与列表正文边界。移动密度要求真实非空工作项和状态/优先级/负责人/截止四字段，检查标签、值、尺寸、边界和互不重叠。 |
| Presence | 只有自己时隐藏与当前组件一致；第二用户上线/离线同时检查双方 UI 与精确 API 名单，等待窗口短于 30 秒兜底轮询，没有靠刷新或空名单通过。 |
| 多实例 Presence | 保留 A/B 不同地址且逐一匹配隔离 runner 地址的约束，追加非空 REDIS_URL 要求；两个浏览器分别访问两个实例，并分别核对共享名单精确为 demo + 临时用户 U。B 的可见等待为2.2秒、A 跨实例无刷新更新为6秒、B关闭后A隐藏及精确名单回落为7.5秒，均未放宽。读取快照的 fetch 不触发页面刷新；任何等待失败记录 false 并导致最终退出1，独立缓存 wrapper 没有修改。 |
| 安装 | roles/permissions 从真实 seed-data 得到精确集合；保留组织级权限、role:manage、precheck 非空且逐项成功以及真实数据库选项进入下一步。修复后的文档命令控制流已独立单测，完整页面执行由主线程验证。 |
| 发布 gate | 未完成任务时 UI disabled，直接 API 返回 422 / `BLOCKED_BY_PREREQUISITE` 与精确原因，completedAt 仍为空；完成任务并建立完整 gate 后才允许完成。release-ready fixture 使用真实领域服务和最终真实 gate 查询。 |
| MCP / 权限 | npx smoke 使用官方 SDK 连接默认 Code 协议，精确三工具列表、whoami 契约、执行身份与 complete 事实。只读/策略拒绝测试改用有效且 userConfirmed 的写参数，确保确实命中 FORBIDDEN，而不是提前被参数验证拒绝。 |
| RAG / Assistant | 动态加载 workflow 后才调用已提供工具；provider 每轮三次重试与 runtime 一次规划超时恢复对应六次上限，另有第四次恢复正向。TEAM/策略撤销保留完整失败 reply、非空计量、空 answer/citations/scope、reset、无 delta 与业务 title/version 不变。ORG 撤销、禁用、幂等 requestId 只落一行和只调用一次模型的断言保留。 |
| AI / compliance / audit | 创建对话 provider 使用 purpose LLM，embedding 审批由专项套件覆盖；索引超限拒绝、检索不受影响、加密与不回显、用量累加仍有实际断言。compliance 的本人/他人权限、文案快照、撤回与不作门禁检查保留；audit 改普通配额键，仍验证真实 HTTP 与审计结果。 |
| webhook / 工作项 / wiki / workflow | webhook 仍检查 DEAD、尝试5次、响应500与重放按钮；详情添加关联后出现、移除后为空、评论发布后可见均保留。wiki 先验证有子页不能删父再清理子页。board 按真实有效 state key 去重集合核对，与生产 distinct on(key) 一致，排序和空列检查仍在。 |
| 隔离与备份 | 随机库、BASE、DATA_DIR 和清理由本次资源限定，禁止误用开发库；仅多阶段 `e2e-system-backup.ts` 总预算放宽到30分钟。其每阶段180秒、正常/抗TERM取消退出130、20秒内结束、库/目录/子进程消失的断言仍保留，普通套件10分钟上限未变。 |
| 压测 | errors 或 violations 非零时设置 exitCode 1，强化实际失败门禁。 |
| 视觉基线与导入记录 | 普通视觉验收缺少任一基线直接失败，只有显式 UPDATE 才写基线；图像差异阈值和尺寸检查保留。导入记录样式检查先进入真实 history tab，后续数据行/空态与样式断言未删除。 |

## 最终追加差异复核

`scripts/presence-snapshot.mjs` 将快照轮询移到 Node 侧，每轮真正 await `page.evaluate` 的同源 fetch/JSON 结果，不依赖异步 `waitForFunction` predicate 的重试行为。唯一 deadline 在循环外建立；请求最多1000ms且向下取整到剩余预算，响应传输也计入预算，deadline 到达之后的精确匹配仍失败。人数、在线数组长度与排序后的完整用户名集合必须同时匹配；网络错误、非2xx、空或畸形响应均继续在原预算内等待。单实例与多实例脚本都导入该 helper，原 UI 断言及2.2秒/6秒/7.5秒时限保持，无页面刷新。

`tests/presence-snapshot.test.ts` 的8例覆盖首次false后重试、deadline相等/超时的迟到匹配、人数及集合错误、网络错误/空响应、剩余请求/轮询预算、1000ms请求上限与实际浏览器predicate的同源fetch。文件进入 `vitest.config.ts` 默认 `tests/**/*.test.ts` glob；不再把回归放在未接入默认测试的 `scripts/*.test.mjs`。本追加审查只读测试源码，没有重复执行这8项或先前整批单测。

`accept-im.mjs` 使用完整锚定的 `/^即时消息(?:\s*未配置)?$/` heading name，仅允许真实可选状态；`SettingsSection.tsx:35` 的 h2 包含 status span，`ImSettings.tsx:94-95` 的紧凑标题和空列表状态与该定位器一致。保留15秒等待及后续添加渠道/功能断言，没有改为宽泛子串匹配。

`src/client/styles/tables.css:414-416` 在已有≤600px媒体规则内，只有 `.page.table-page` 出现直接子级 `.table-batch-bar` 时才将工具栏 max-height 从34dvh限制到24dvh。`TableViewPage.tsx:263` 的批量操作栏确为该页面直接子级；未选择时不匹配新增规则，桌面视口也不受影响。原 `overflow:auto` 保留，筛选内容通过工具栏独立滚动继续可达。24dvh沿用原通用矮窗口上限；`accept-table-scroll.mjs:165` 的360×740批量选择后数据区≥100px断言仍在，没有降低门槛。此处只读CSS/DOM/断言，完整 final2 浏览器几何结果由主线程验证。

此前仅核对外键的逐行清理结论已撤销：`drizzle/0083_delivery_evidence.sql:41-49` 的保存函数拒绝DELETE，`0084_release_gate.sql:28-32` 也为candidate/verification/feedback启用相同不可变触发器。最终 `accept-planning-lifecycle.mjs:14,161` 在顶层和finally均调用 `assertIsolatedTestEnvironment`，完全移除独立 postgres客户端及 audit/project/历史逐行写删清理，关闭浏览器和业务连接后将历史留在本次随机库中。没有禁用或删除触发器、修改外键、设置复制会话绕过保护，也没有改生产删除策略。真实发布门禁的负向422/未完成状态与正向完整夹具、归档恢复断言保持。

隔离检查要求数据库名匹配 `feronavi_test_` 加32位随机hex、PostgreSQL URL路径等于该名，BASE必须等于runner提供的 `FERONAVI_TEST_BASE_URL`，不回落开发库；`_env.ts` 也先校验再bootstrap。外层 `run-isolated-test.ts:99-102` 仍先SIGKILL本次子进程组、再停止本次临时app，finally执行 `database.cleanup`。库名来自 `createIsolatedDatabase` 的randomUUID且只有成功CREATE后才允许cleanup，DROP使用闭包中的本次名称并带FORCE，然后清理本次临时目录。这保留不可变历史直到本次整库销毁，取消/失败仍进入外层finally；不是把夹具写入用户现有环境。此次只复核控制流与隔离护栏，没有运行数据库或浏览器清理探针。

`public/THIRD_PARTY_NOTICES.txt:219,1811` 的最后追加差异仅把两处dompurify版本索引从3.4.18同步到lockfile中的3.5.0：一处是包/许可索引，另一处是Apache许可正文之前的包名列表。git diff没有许可正文或其他条目变化，旧版本标签没有残留。本次使用本地两版本包中的 `LICENSE` / `LICENSE-MPL` 执行字节比较，均完全相同；3.5.0文件SHA256也逐项匹配 `.cache/full-audit-20261204/dompurify-notice-evidence.json`：LICENSE为`cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30`，LICENSE-MPL为`fab3dd6bdab226f1c08630b1dd917e11fcb4ec5e1e020e2c16f83a0a13863e85`。该静态库存同步未改变声明许可或许可正文，没有发现新增重要问题；未整读10251行文件或运行测试，候选镜像重新构建及完整镜像矩阵结果仍由主线程验证。

## 独立验证与覆盖边界

本轮实际执行，没有数据库、Redis、浏览器或外部服务连接：

```text
node node_modules/vitest/vitest.mjs run tests/session-last-seen.test.ts tests/table-create-navigation.test.tsx --maxWorkers=1
2 files / 7 tests passed，3.65s，exit 0

node node_modules/vitest/vitest.mjs run tests/isolated-runner.test.ts --maxWorkers=1
1 file / 7 tests passed，655ms，exit 0

node --check：改动及新增 .ts/.mjs 共73文件（原71、最终追加helper/测试2）；最终变化的两条Presence、IM与planning脚本也再次检查，最后改为整库清理的planning版本再次检查，0失败
git diff --check：无输出，exit 0
```

第一轮的三个安全测试文件 / 103 项已经通过，本轮遵照主线程资源约束没有重跑。新增 runner 测试使用服务/进程替身与模拟时钟，证明入口分支、环境传递、清理顺序和超时结果；不声称它启动了真实安装页面或杀死了真实子进程。TSX 单测覆盖本轮表格改动；node --check 不等同于完整类型检查或构建。新增 sidebar Playwright 测试的 soft expect 仍使 suite 失败，仅延后汇总错误；本审查只读其源码，没有运行它。

发布 gate 的正向夹具直接插入模拟 provider evidence/receipts，能验证完整 gate 组合与调用约束，不能证明真实远端 provider webhook/API 核验。布局测试部分按 computed style 取期望宽度，能发现不遵循当前配置与不居中，不能独立锁定设计 token 的数值正确性。

XLSX 的固定保守限额与最小 XML 支持子集、同步解析和预算内 JS 内存倍数开销，SSO 的 host-only Cookie 信任边界、未重新审计全部 IdP 身份联结，均沿用首轮报告的明确边界。本审查没有运行压力基准，也没有重启主线程正在执行的完整矩阵。

## 审查快照

完整 tracked diff 的 git blob 指纹：`636c7b69c1bfcd79adf28e48ce2871dabcb060fb`。新增 runner 测试指纹：`fead06a002e152aadabd964b9188350d41febf88`。最后追加差异只作独立静态复核、许可证字节/指纹比对与语法检查，未运行新增测试、数据库或浏览器。最终追加文件指纹如下：

| 文件 | git blob |
| --- | --- |
| scripts/presence-snapshot.mjs | `0a8d9d4a127363200a89a9095d64484f96dd7783` |
| tests/presence-snapshot.test.ts | `1d27ee49e8e19d72c8d658d9d35da6274d0e70c3` |
| scripts/accept-presence.mjs | `30f364540bc31baa4ab7d88e623d13aa960cc22a` |
| scripts/verify-multi-instance-presence.mjs | `26ce965b367e84fcb18e1be667df5760ec2b26f0` |
| scripts/accept-im.mjs | `e6c17a8681c8355d4c27d53a860dff6f70b7bbe3` |
| scripts/accept-planning-lifecycle.mjs | `3ed7b28bea79d0bf6722666fe84c976d59e7e20b` |
| src/client/styles/tables.css | `432a9ad9637afc7e3a01132c203809cc6eb1df20` |
| public/THIRD_PARTY_NOTICES.txt | `c3dd7ccfac29e414e139f920420008cf4a4183f2` |

主要最终源码指纹：

| 文件 | git blob |
| --- | --- |
| scripts/run-isolated-test.ts | `2b59c22ea640a3851790e860f7d6190d0a1f4454` |
| scripts/e2e-mcp.ts | `ae388ca6238cb30b3b66c24a2793f443ba50e6ca` |
| src/client/routes/TableViewPage.tsx | `b2590930cb099b992d2cad378bf53a287da326eb` |
| src/server/auth/session.ts | `02c3ffd58352a34f91239ef9b83fa7df41e6137b` |
| src/server/services/setting.service.ts | `20fb88eb0f27e9fb638f3f8e87353766db613997` |
| src/server/lib/xlsx.ts | `96fe6abac9da2eb769b79b33591cbad003479c6a` |
| src/server/services/ai-config.service.ts | `abdaf2d79e3758ce182f39ee2440133a7820fb90` |

如果合并前还有实质实现或断言改动，应针对新差异追加复审；此报告的通过结论只覆盖列出的快照。
