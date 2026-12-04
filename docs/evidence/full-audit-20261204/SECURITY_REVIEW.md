# 安全修复独立审查

审查时间：2026-12-05（Asia/Shanghai）。分支 `feat/cli-0.4.1`，基线/当前 HEAD `c887238f1adb223e2428d95ffd68974b242b17b2`；审查对象为未提交修改。审查遵循全局 `AGENT_RULES.md` 和 `requesting-code-review` reviewer 模板，执行只读代码审查与三份隔离单测，没有连接开发数据库、缓存或外部目标，没有启动全套测试，没有修改产品源码。

## 已确认的改进

- `auth.ts:214-235` 仅从管理员保存的 `mcp.publicUrl` 取 origin 生成找回邮件链接，令牌执行 URL 编码；请求 Host 与代理头不再参与。`public-origin.ts` 拒绝非 HTTP(S) 协议、无效 URL 和 userinfo，缺少可信配置时不查询账号或签发令牌。`setup.ts` 的能力标志与相同条件一致。
- `compliance.ts:178-213` 为每次随机 state 设独立 HttpOnly/Lax Cookie，回调在授权码兑换之前比较 Cookie，成功与失败均清理对应 Cookie。多标签握手使用不同名字；`sso.service.ts:143-150` 仍以 DELETE RETURNING 原子消费 state，并检查服务端有效期。未发现本轮浏览器绑定的直接绕过。
- `ai-config.service.ts:286` 在解密、发送保存密钥之前验证临时目的地址；`ai-embedding-change.service.ts:105` 在构建候选配置之前验证更新地址与密钥，避免候选把旧密钥组合到新地址。`safe-fetch.ts` 的 DNS 固定与拒绝跳转继续覆盖发送路径。
- 最终 `setting.service.ts:85-108` 在同一事务持有固定 advisory lock 后检查 AI 地址/密钥对，`deleteSettings:132-138` 使用同一事务锁；通用设置与 provider 的生效配置写入共用这一服务边界。最终 provider UPDATE 将旧地址与旧密文纳入并发前置条件，没有匹配行即返回 `VERSION_CONFLICT`。
- `xlsx.ts` 先审计全部 ZIP 中央目录，再按需解压；检查目录、本地头、数据描述符、范围重叠、声明尺寸、真实输出尺寸、实际压缩流消耗与 CRC。真实解压具有输出上限；无关条目不解压但仍计入目录预算。跨工作表共用行、单元格物化与文本预算，稀疏补空计数，重复工作表关系/目标拒绝。
- XML 使用向前扫描和完整 QName 比较，标签/属性结构、DTD、非法实体、嵌套深度与表格父节点受检查；自闭合 `<t/>` 不再吞并后续富文本。本轮新增测试覆盖上述边界，并包含独立 openpyxl 多表夹具。逐段审阅未发现新的 ZIP 解压或 XML 扫描资源绕过。

## 首轮发现与最终复审闭合

以下问题均已发送主线程，并复核最终修改。**当前无未闭合的 Critical / Important 问题。**

### [P1，已闭合] 通用设置入口可改变对话目的地址而保留已保存密钥

位置：`src/server/routes/settings.ts:37-40`，`src/server/services/setting.service.ts:85-102`；后续读取/发送分别在 `src/server/services/ai-effective-config.service.ts:49-79`、`src/server/services/assistant-provider.ts:125-133`。

`PUT /api/v1/settings` 对 embedding 键要求变更审批，但允许直接更新 `ai.chatBaseUrl`。该路径不调用新的目的地址校验，写入新地址时保留 `ai.chatApiKey`，同时删除 `ai.chatIdentity`；实际对话配置随后读取新地址与旧密钥并组成出站请求。因此 provider 服务的防护尚未覆盖同一项安全要求的另一条持久化入口。

需要在所有公开设置写入处绑定地址与密钥；可禁止通用设置直接修改这些绑定字段，或在服务层做同等目的地址验证。须保留既有敏感值语义：`null`、空串、掩码在 `putSettings` 中表示“不修改密钥”，不能作为显式新密钥绕过校验。

最终处理：服务层对 embedding/chat 两组地址与密钥执行同等绑定校验，正确区分 `null`、空串、掩码的 no-op 语义；原地址缺失但旧密钥残留时，新增地址必须提供新密钥。写入与删除在同事务使用相同 advisory lock，防止检查快照与保存组合被并发改动。新增 `tests/settings-credential-destination.test.ts` 覆盖两组配置、四种旧密钥保留方式、孤立密钥、同地址尾斜杠、新密钥、无密钥与删除地址情形。

### [P2，已闭合] Provider 旧快照可破坏并发保存后的密钥/地址绑定

位置：`src/server/services/ai-config.service.ts:125-143`。

事务没有指定更强隔离级别，也未对读取的 provider 加行锁；读取与最后仅按 id 执行的 UPDATE 之间还有异步地址检查。交错为：A 读取旧行并准备保存同一旧地址、未提供密钥；B 先保存新地址与新密钥；A 使用旧快照通过同地址校验，再把地址写回旧值而保留 B 的新密钥。最终保存的地址/密钥不再是同一次批准的组合。事务自身不会消除默认 read committed 下的这一交错。

建议在 provider 读取时 SELECT FOR UPDATE，或将目的地址/密文版本纳入 UPDATE 条件并在冲突时要求重读。应增加不发送网络请求的并发交错测试。

最终处理：`ai-config.service.ts:143-144` 对 UPDATE 增加 id、旧 baseUrl、旧 apiKeyEncrypted 条件；无旧密钥时采用 SQL IS NULL，零匹配行抛出 `VERSION_CONFLICT`，后续生效配置写入不会执行。新增隔离测试通过真实 PgDialect 检查生成的条件，分别覆盖有密钥快照变化、无密钥正常换地址、等待期新增密钥三种情形；未发现此修补的新遗漏。

### [P2，已闭合] 独立图表页导致正常数据工作表无法导入

首轮 `parseXlsx` 将工作簿全部 `<sheet>` 按 worksheet 根节点读取，包含 chartsheet 时会拒绝整个工作簿，较基线构成兼容性回退。最终 `xlsx.ts:411-442` 识别普通和 Strict 两种 chartsheet 关系 Type，保留 ZIP 条目预算、目标存在性、工作表元数据数量与关系/目标去重，随后跳过图表页内容解压；新增图表页在前、数据页在后的兼容夹具。当前不再影响同一工作簿的数据页导入。

## 明确的残余边界

- XLSX 限额是固定的保守导入策略（单条 32 MiB、总解压 64 MiB、2048 条目、10 万行、200 万物化单元格、32 MiB 输出文本），超限正常文件会被明确拒绝；所读 XML/输出在预算内仍可能占用预算数倍的 JS 内存，且解析为同步工作。没有执行压力基准，也没有把局部测试通过等同于性能证明。
- XLSX 只支持当前最小 XML 子集；CDATA、带前缀的表格根、ZIP64 和加密工作簿仍拒绝。独立图表页及内嵌图表/图片等无数据资产不解压；仅有图表页、没有数据工作表的文件会明确拒绝。
- SSO 的浏览器绑定基于正常的 host-only Cookie 信任边界；本轮未重新审计 IdP 信任、子域 Cookie 注入、身份联结或全部 OIDC 验证规则。
- 没有重跑正在由主线程执行的广泛矩阵；并发测试使用替身及真实 SQL 条件生成器，不等同于多连接 PostgreSQL 压力验证。

## 独立验证

在最后的 nullable CAS 测试与 chartsheet 修补之后运行：

```text
node node_modules/vitest/vitest.mjs run tests/ai-credential-destination.test.ts tests/settings-credential-destination.test.ts tests/xlsx-limits.test.ts --maxWorkers=1
Test Files 3 passed (3)
Tests 103 passed (103)
Duration 4.07s
exit 0
```

三个文件均使用纯解析或显式数据库/传输替身，不开启真实网络、数据库或缓存连接。此前尝试 `pnpm exec` 时，pnpm 的自动依赖状态检查因无 TTY 中止，测试尚未执行；改用现有 Vitest 入口后完成上述验证。目标源码 `git diff --check` 无输出、退出 0。找回与 SSO 测试在本次独立审阅中仅检查源码，执行结果由主线程另外验证。

最后复核的源码 git blob 指纹：

- `src/server/lib/xlsx.ts`：`96fe6abac9da2eb769b79b33591cbad003479c6a`
- `src/server/services/ai-config.service.ts`：`abdaf2d79e3758ce182f39ee2440133a7820fb90`
- `src/server/services/setting.service.ts`：`ef18c03ef5289747a95a7e513e6d3fbaae3fef60`

## 结论

最终审阅版本：**本审查范围内可以通过安全代码审阅**。首轮发现的通用设置入口遗漏、provider 并发错配和 chartsheet 兼容性回退均已闭合；密码找回、SSO state 浏览器绑定与 XLSX 资源限制未发现重要新增问题。此结论限于列出的源码与支持边界，全批次合并由主线程结合其余矩阵检查决定。
