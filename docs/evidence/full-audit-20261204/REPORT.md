# Feronavi 0.4.1 候选版完整功能与安全验收

报告日期：2026-12-04（客户端 Asia/Shanghai）。执行跨过宿主本地午夜，原始日志保留实际 UTC/本地时间。

验收对象：分支 `feat/cli-0.4.1`，起始提交 `c887238f1adb223e2428d95ffd68974b242b17b2` 及本轮修改。CLI 功能为已完成的 0.4.1 开发成果（CLI 包版本 0.1.0，MCP 包版本 0.2.0），本轮追加全项目验收与修复。只做本地操作，没有推送、PR、合并、发布或远程 CI。

## 结论

适用的 179 套服务端、106 套浏览器、30 套数据库集成测试全部通过。最终全量单测 275 个文件、2363 个用例通过，14 项静态/构建检查和 4 项 Playwright 核心回归通过。

完整负载测试：通过原有延迟预算。候选镜像验收：构建、全新部署、0.4.0 升级与回退、Code Mode 联调、已发布 MCP 包的 npx 联调及 OS 扫描门禁通过。

本轮已完成自动测试矩阵与定向安全审查。2026-12-05 补审新增：109 张视觉截图已审阅，三组原始视觉脚本独立比较通过；Linux 三引擎 147/147、真实 LDAP/SCIM 11/11、内置助手 Tools/Code 两种真实模型冒烟通过。修复验收启动模式和发布前置条件后，完整外部 Codex MCP 业务验收最终 18/18、99 次真实工具调用通过；中途供应商限流后重连成功，发布供应商记录为隔离夹具。详见 [补充报告](FOLLOWUP-20261205.md) 和 [外部 MCP 跟进](MCP-FOLLOWUP-20261205.md)。本报告不证明所有发布条件已满足或不存在漏洞。

## 最终测试矩阵

| 检查 | 结果 | 证据 |
| --- | --- | --- |
| 全量单测与覆盖率 | 275 文件 / 2363 用例通过 | .cache/full-audit-20261204/unit-coverage-final3.log |
| 服务端真实数据库验收 | 179/179 套通过 | matrix.json 的 server |
| 浏览器适用验收 | 106/106 套通过 | matrix.json 的 browser |
| 数据库集成测试 | 30/30 套通过 | matrix.json 的 integration |
| 静态/契约/构建检查 | 14/14 通过 | .cache/full-audit-20261204/static-final2.log |
| Playwright 核心路径 | 4/4 通过 | .cache/full-audit-20261204/playwright-final2-playwright.log |
| CLI Node 20.0.0 / Node 24.18.0 | 各 77/77 用例通过 | static 的 cli-node20 / cli-node24 |
| MCP 包 | 14/14 用例通过 | static 的 mcp-package |
| 专用数据库镜像 | db-image、历史恢复、migration-lock 三项真实脚本通过 | .cache/full-audit-20261204/db-image-acceptance/os-db-runtime-acceptance.json |

覆盖率：语句 44.36%，分支 46.01%，函数 42.77%，行 45.53%。初始行覆盖率为 44.22%；覆盖率不是漏洞检出率。

14 项检查包括客户端/服务端类型检查、lint、架构约束、工具输出契约、助手覆盖、i18n、对比度、图标、客户端/服务端构建、两种 Node 的 CLI 及 MCP 包测试。

业务覆盖认证与改密、角色/项目权限、令牌、MCP Tools/Code、工作台与导航、项目/工作项/缺陷、Wiki 与附件、CSV/XLSX、评论与实时协作、计划与版本门禁、测试执行、RAG/统一助手、集成/消息/Webhook、调度任务、安装、备份恢复与历史升级。部分厂商行为使用明确的隔离模拟，不代表真实厂商端到端验收。

## 已修复并复测的问题

1. **AI 密钥与目的地址错配**：临时模型发现、embedding 变更、provider 编辑及通用设置统一绑定旧密钥与保存地址；换地址必须明确提供新密钥。设置检查/写入共用事务锁，provider 更新加入旧地址/密文并发条件，避免交错保存破坏绑定。
2. **找回邮件目的地址**：只采用管理员保存的合法 `mcp.publicUrl` origin，不信任请求 Host/代理头；没有可信公共地址时禁用找回入口，不签发令牌。
3. **SSO 浏览器绑定**：每次 state 使用独立 HttpOnly Cookie，production 使用 Secure；回调在兑换授权码前校验，成功和失败均清理，保留原子消费和有效期约束。
4. **XLSX 资源与格式边界**：限制 ZIP/XML/行列/单元格/共享文本资源，检查目录及条目尺寸、范围与 CRC，使用单向 XML 扫描；兼容含 chartsheet 的正常数据工作簿。
5. **会话后台更新时间**：捕获异步 touchLastSeen 异常，避免 unhandled rejection 导致进程退出；相关单测和真实 resource-events 复测通过。
6. **表格创建后的导航**：保存成功只绕过已保存草稿的导航 guard，真实创建→自动详情路径通过。
7. **MCP Code 地址保存**：将 `mcp.codePublicUrl` 纳入允许键；实际路由 66/66 验证双地址发现、危险 URL 拒绝、仅改 Tools 保留 Code 和显式清空。
8. **手机批量选择布局**：360×740 时数据区原为 94.4px。只在批量栏出现时把筛选区上限限制为现行通用 24dvh，保留独立滚动和所有操作；原至少 100px 门槛及 8 视口×16 列表验收通过。
9. **依赖修补**：DOMPurify override 更新为 3.5.0，冻结锁文件检查、构建及依赖审计通过。Linux 镜像专项盘点又发现声明库存未同步版本，两处索引已更新；两版本许可证正文逐字节一致，原失败和修复后镜像验收均保留。

同时修正失效的 UI 选择器、安装入口、演示数据/权限常量、发布门禁夹具和测试等待逻辑，没有降低布局、时限或安全断言。Presence 使用 Node 侧 await 实际 fetch/JSON，保留单一 deadline 和精确名单；两条真实在线状态验收通过。计划发布证明保持不可变触发器，由隔离 runner 删除整座一次性库。视觉比较不再在缺基线时自动生成并判通过。负载测试有预算违规时退出 1。

新增侧栏测试覆盖桌面 224→76→224px、主内容不被遮挡及手机 248px 独立菜单。原失败日志与复测结果均保留；更新汇总按各套日志实际结束时间选取，性能还读取 JSON 预算和完整时长，避免聚合文件覆盖旧结果或退出码掩盖失败。

## 安全验证

- 认证/会话、密码找回、SSO state、CSRF、权限/项目隔离、令牌吊销、MCP Tools/Code 计划确认与沙箱边界。
- SSRF 与出站密钥目的地、DNS/跳转边界，上传/下载与路径边界，SQL/命令注入、XSS、导入资源耗尽、密钥/日志和备份安全边界。
- 独立审阅执行 103 项定向安全单测；最终差异复审无未闭合的重要发现。详见 SECURITY_REVIEW.md、FINAL_REVIEW.md；这些测试与全量矩阵存在重叠，不重复相加。
- pnpm 依赖审计：info/low/moderate/high/critical 均为 0，成功退出，未静默豁免。
- Gitleaks 8.30.1 来自官方发布，SHA256 已校验。历史 770 commits 原始 11 个命中；最终源码 snapshot 原始 3 个命中、退出 1，均人工复核为隔离测试数据/业务编号，确认真实凭据泄漏 0。不能把原始扫描说成零命中。

| 镜像 | 系统 | 漏洞总数 | HIGH/CRITICAL | 无修复 HIGH/CRITICAL |
| --- | --- | --- | --- | --- |
| ghcr.io/feronavi/feronavi-db:16-0.2.1 | alpine 3.24.4 | 0 | 0 | 0 |
| feronavi-full-audit-app:0.4.1 | alpine 3.24.4 | 0 | 0 | 0 |
| ghcr.io/feronavi/feronavi-cache:8-0.1.0 | alpine 3.24.4 | 0 | 0 | 0 |

OS 扫描使用 Trivy 0.76.2 的固定镜像 digest，官方漏洞库更新于 2026-12-04T13:10:37Z（OCI layer SHA256 与下载文件已校验），没有使用旧缓存。门禁包含尚无修复版本的 HIGH/CRITICAL。详细结果见 security-scans.json；允许：未发现HIGH/CRITICAL；报告仍可能包含其他级别漏洞。

安全测试限于本轮源码、已识别威胁与上述可复现实验。XLSX 固定限额会拒绝部分大型正常文件，预算内同步解析仍有内存/CPU成本；未做专项 XLSX 峰值内存基准。IdP 信任、子域 Cookie 与身份联结等未执行全面外部渗透测试。

## 灾备、部署与运行验证

备份总演练完整通过：safe/full 跨库恢复，103 个数据集的 IDs/数量/稳定内容与附件哈希检查，safe 排除登录/API/SCIM/凭据，full 保留加密配置与真实登录，真实重建与本地审计/任务历史保持；9 类错误归档/导入失败、2 份已提交历史 v1 归档；SIGTERM 及忽略 TERM 的子进程两种取消均证明无数据库/目录遗留。浏览器备份检查还覆盖 worker 创建、下载、删除、跨库恢复、权限、重建失败及重试。

| 候选镜像步骤 | 结果 | 耗时 |
| --- | --- | --- |
| image-build-final | 通过 | 46.7s |
| deployment-final | 通过 | 64.3s |
| upgrade-final | 通过 | 116.7s |
| code-mode-image-final | 通过 | 39.1s |
| published-npx-final | 通过 | 46.0s |
| os-scan-final | 通过 | 10.6s |

候选应用 image ID：`sha256:e7ed5c0516b300875cca171891e6495ee0ff30961fa66306c5255ab9de3d8030`。数据库镜像为 `ghcr.io/feronavi/feronavi-db:16-0.2.1`，验收 image ID 为 `sha256:2c76913106fe10d166694b77fc1f52ce03f233c9a42db738fb82d863e3b20676`。

候选构建使用正式四阶段 Dockerfile 的等价离线依赖安装版本，当前 pnpm 锁文件冻结；Linux 生产依赖在同一 musl 基线安装，运行层不复制 macOS/glibc node_modules。正式在线安装构建曾受网络/IO阻塞，不能把旧 0.4.0 镜像计为候选通过。

部署检查包括非 root、全新卷安装/改密/真实 CRUD、worker 队列、附件字节、重启数据保留、MCP 初始化/工具复读/吊销及生产 SPA。升级检查从真实 0.4.0 镜像开始，验证迁移、附件/主密钥/密文、备份回退及再次升级。镜像 Code Mode 检查真实打包后仓库外 npx、内置助手确认、Linux app/worker、QuickJS 编译 Worker/异步桥/WASM 64MiB 限额及实际生产依赖声明。

## 性能

| 检查 | 实测 | 判定 |
| --- | --- | --- |
| 10 分钟负载 | 600156ms；89179 请求，0 错误，148.59 RPS | 通过原有预算 |
| 10 分钟 SSE | 600006ms；250 连接，29 次通知全部送达，P95 323.4ms，无异常断线 | 通过 |
| 20 分钟 soak | 1200353ms；91465 请求，0 错误，76.2 RPS | 全部 checks 通过 |

初始负载虽然退出 0 且 54,957 请求无错误，但 comments.create P95=569.8ms 超过 300ms，明确保留为失败。修改退出码门禁后，最终完整 600 秒单独复测：无预算违规。未增加原延迟阈值。

最终负载逐接口延迟：projects.list P95=141.5ms；workitems.table P95=115.3ms；workitems.detail P95=112.1ms；workitems.board P95=198ms；search P95=281ms；issues.stats P95=153ms；comments.create P95=157.3ms；issues.global P95=125.7ms；notifications P95=107.2ms。RSS 404→556MB，最高 556MB，PG 连接最高 11。soak RSS 387→317MB、最高 469MB、斜率 -3.5MB/min、PG 最高 11。压测为当前单机环境，未替代正式生产容量或特定硬件基线。CLI 本轮实测为 macOS x64 的 Node 20/24，没有 Windows/ARM 实机验收。

## 未覆盖与不适用项

原始浏览器矩阵 122 套已全部尝试；初始 76 pass /45 fail /1 skip 中含无断言 helper 和缺基线自动生成，不能直接用作验收结论。最终适用 106 套全绿；其余按下表分类，部署/升级和数据库镜像另外独立验收。

| 脚本 | 分类与原因 |
| --- | --- |
| accept-db-image.mjs | 去重：指定数据库镜像已独立验收 |
| accept-deployment.mjs | 候选镜像部署已独立验收 |
| accept-image-upgrade.mjs | 候选镜像升级与回退已独立验收 |
| accept-ldap-scim.mjs | 2026-12-05 补充通过：独立真实 LDAP/SCIM 11/11 |
| accept-linux-browsers.mjs | 2026-12-05 补充通过：Linux 三引擎 147/147，无跳过 |
| accept-ops-db-restore.mjs | 跳过：没有显式指定操作系统恢复目标 |
| accept-published-npx-docker.mjs | 候选镜像与已发布 feronavi-mcp@0.2.0 已独立联调 |
| accept-rag-codex.mjs | 辅助脚本：没有执行验收断言 |
| accept-vector-codex.mjs | 辅助脚本：没有执行验收断言 |
| accept-visible-business.mjs | 不适用：硬编码历史实例，保留隔离护栏 |
| accept-visible-codex.mjs | 辅助脚本：没有执行验收断言 |
| accept-visible-rag.mjs | 不适用：硬编码历史实例，保留隔离护栏 |
| accept-visible-vector.mjs | 不适用：硬编码历史实例，保留隔离护栏 |
| accept-visual-routes.mjs | 2026-12-05 已审阅并独立比较：81/81 |
| accept-visual-wide.mjs | 2026-12-05 已审阅并独立比较：4/4，逐张差异 0% |
| accept-visual.mjs | 2026-12-05 已审阅并独立比较：24/24，逐张差异 0% |

外部 `e2e-mcp-agent.ts` 曾遇到真实供应商限流/stream interrupted；2026-12-05 跟进先修复验收启动器遗漏 Tools 模式和发布候选前置条件，再实际通过 18/18、99 次工具调用及数据库持久化检查。供应商限流、无工具和 16/18 的历史失败证据均保留，详见 [外部 MCP 跟进](MCP-FOLLOWUP-20261205.md)。`e2e-code-mode-llm.ts` 已在 2026-12-05 通过只读演示实例的模型配置，在两种模式的随机测试库验证真实模型回答及调用用量；未访问开发环境。发布供应商记录是测试夹具，不代表真实合并、CI 或部署。`e2e-code-mode-image.ts` 已移到上述候选镜像独立矩阵，不在 179 套中重复统计。

2026-12-04 缺失的视觉基线当时只是待审阅的回归参照。初始脚本生成的 28 份图已移为缓存参考，未作为批准基线。2026-12-05 重新生成 109 张未遮罩首屏并逐组审阅，批准其本地基线后关闭更新模式，用三套原始脚本独立复跑通过；没有更新基线来掩盖失败差异。

2026-12-04 的普通/宽屏视觉门禁曾分别真实运行：缺少 24/4 份已审阅基线，均退出 1，并未生成基线。该失败证据仍保留在 evidence-index.json；2026-12-05 补审与通过证据独立收录于 followup-evidence-20261205.json。

## 隔离与证据

服务端/浏览器主矩阵与数据库集成测试使用本轮专用 PostgreSQL 容器及随机 `feronavi_test_<32 hex>` 数据库；镜像部署/升级专项使用本轮独立 Compose 容器与新卷。临时数据目录、缓存/多实例均独立，未访问开发数据库/缓存，未停止或改动用户原有容器。

详细原始日志与 JSON：`.cache/full-audit-20261204/`；逐套最终状态、退出码、耗时、日志路径见 matrix.json。源码/锁文件、测试修补及本报告本地提交。清理记录见 `.cache/full-audit-20261204/cleanup-final.json`；敏感 state.json、导出的候选源码树和本轮临时资源在验收后移除，保留脱敏证据。

本目录保留单测日志、原始性能报告（含初始失败）、镜像漏洞扫描结果及工具校验信息；evidence-index.json 记录本轮原始日志/结果文件的 SHA256。首次镜像声明漏项的失败证据已移到 `*-before-notice` 文件/目录，image-evidence-relocation.json 保存原路径映射，避免将首次日志误认为新镜像复测。
