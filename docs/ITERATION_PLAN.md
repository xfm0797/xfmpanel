# XFMPanel 迭代计划（P1–P3）

> 生成时间：2026-12-13　基线提交：`e93f236 feat: update workspace`（含 P0、P1）　工作树：干净
>
> **状态机规则**：每条目仅允许 `未开始 → 进行中 → 已完成` 单向流转，状态变更必须绑定到具体落盘产物（提交 / 测试通过）。用户确认前，本计划所有条目保持 **未开始**，不视为已执行。
>
> **续跑规则**：每次续跑只推进「下一条未完成项」（见文末指针），禁止全量重启扫描。

---

## 0. 已完成基线（P0 / P1）

| 编号 | 内容 | 证据 / 产物 | 状态 |
|------|------|-------------|------|
| P0-1 | 任务 DTO 脱敏 + 秘密不持久化 + 历史迁移清理 | `panel/src/services/tasks.js`、迁移 `002_scrub_task_secrets.sql` | 已完成（`d0d75d1`） |
| P0-2 | fs-safe 路径 no-follow 校验 | `agent/src/lib/fs-safe.js` | 已完成（`d0d75d1`） |
| P0-3 | exec 输出上限 + 进程组 kill + 取消信号传播 | `agent/src/lib/exec.js`、`agent/src/agent.js` | 已完成（`d0d75d1`） |
| P0-4 | 认证失败窗口 + 账号枚举 + 会话 Cookie 续期 | `panel/src/routes/auth.js`、`services/sessions.js`、`http/security.js` | 已完成（`d0d75d1`） |
| P0-5 | 删除站点后保留备份元数据 | 迁移 `003_preserve_backup_metadata.sql`、`services/handlers.js` | 已完成（`d0d75d1`） |
| P1-1 | 备份列表 API（消除孤儿数据） | `services/backups.js`、`routes/backups.js`、`routes/index.js` | 已完成（`e93f236`） |
| P1-2 | 任务秘密加密落盘 + 面板重启恢复 | `lib/secret-store.js`、迁移 `004_task_secrets.sql`、`services/tasks.js` | 已完成（`e93f236`） |

验证基线：回归 `tests/regression.mjs` 63/63 通过；端到端冒烟 `tests/run.mjs` 46/46 通过。

---

## 1. P1 — 剩余高优先级（安全硬伤 / 可靠性兜底，均可本地 stub 验证）

### P1-1 任务执行超时兜底
- **证据**：[panel/src/services/tasks.js:344](file:///workspace/panel/src/services/tasks.js#L344) `executeTask` 直接 `await handlers[op].run(ctx)`，无超时；handler 卡死会永久占用 `running` 槽，仅面板重启时才被标 failed（同文件 L402-411）。
- **现状**：无任务级超时，running 任务可能无限挂起，阻塞并发槽。
- **改动方案**：`executeTask` 用 `AbortController` + `Promise.race` 包一层可配置超时（`config.taskTimeoutMs`，默认 30 分钟），超时 `controller.abort()`（`ctx.signal` 经 `agentHooks` 传到 P0-3 的 exec，由进程组 kill 终止子进程）并标记任务 `failed`、释放槽、清理秘密；handler 晚到的结果不会覆盖已写入的 failed 状态。超时可按类型用 settings `task.timeout.<type>`（毫秒）覆盖，`site.backup`/`cert.issue`/`runtime.install` 有更宽容的内置默认。
- **验证**：`tests/regression.mjs` 新增「单元：任务执行超时兜底」段（注入永不返回的 `test.hang` handler + `test.fast`/`test.fail`），断言 hang→failed、错误含「超时」、`ctx.signal` 被 abort、并发=1 下超时后槽释放使 fast 成功、普通失败不误判为超时。回归 69/69 + 冒烟 46/46 通过。
- **本地可验证**：是。
- **风险**：长任务（大站点备份）可能被误杀 → 已做可配置 + 按类型覆盖（备份 120min、签发 45min、装环境 60min）。
- **状态**：已完成（代码已落地，未提交）

### P1-2 单用户并发会话上限 + 绝对最大存活期
- **证据**：[panel/src/services/sessions.js:19-32](file:///workspace/panel/src/services/sessions.js#L19-L32) 创建会话不限制并发数；[L48-55](file:///workspace/panel/src/services/sessions.js#L48-L55) `touchSession` 滑动续期，理论上只要持续活跃就可无限延长。
- **现状**：单用户可建立无限会话；会话无绝对生命周期上限。
- **改动方案**：新增设置 `security.maxSessionsPerUser`（默认 5），`createSession` 插入后撤销超额最旧会话；新增 `security.sessionAbsoluteMaxHours`（默认 7×24），`findSession` 校验自 `created_at` 起的硬上限，`touchSession` 续期 clamp 不超过该上限。
- **验证**：回归 `integrationSessionLimits`：DB 设 max=2 后连续登录 3 次，断言最旧会话 401、最新 200；把会话 `created_at` 改到 8 天前断言 401、对照会话 200。回归 76/76 + 冒烟 46/46 通过。
- **本地可验证**：是。
- **风险**：踢最旧会话可能中断合法长任务 → 踢会话不取消其进行中的任务（任务与会话解耦），仅登出。
- **状态**：已完成（代码已落地，未提交）

### P1-3 改密/禁用时撤销同用户其它设备会话（行为固化）
- **证据**：[services/users.js:131](file:///workspace/panel/src/services/users.js#L131) `changeOwnPassword` 已调用 `revokeUserSessions(userId, {exceptSessionId})`；[services/users.js:92-94](file:///workspace/panel/src/services/users.js#L92-L94) `updateUser` 在重置密码或 `status='disabled'` 时调用 `revokeUserSessions(id)`。核心行为已实现，仅缺回归测试固化。
- **现状**：改密/禁用/重置密码均撤销相关会话；「登录时踢其它设备」未实现（属可选单设备登录策略）。
- **改动方案**：本轮不新增生产代码（避免改变默认行为），补回归测试固化：①改密踢其它设备、保留当前；②禁用用户踢其所有会话。登录踢设备为可选策略，默认不开启（不影响多设备正常使用），由 P1-2 并发上限兜底，留待后续按需加配置。
- **验证**：回归 `integrationSessionRevoke`（8 条断言）：admin 双设备登录→A 改密→B 401、A 200；创建 userx→登录→admin 禁用→userx 401。回归 84/84 + 冒烟 46/46 通过。
- **本地可验证**：是。
- **风险**：低（仅测试，不改生产逻辑）。
- **状态**：已完成（测试已落地，未提交）

---

## 2. P2 — 中优先级（数据保护 / 可靠性增强 / 防御性）

### P2-1 settings 敏感字段加密落盘
- **证据**：[panel/src/db/seed.js:92](file:///workspace/panel/src/db/seed.js#L92) `setSetting(key, value)` 把 value 直接 `String(value)` 明文入库；[routes/settings.js:42](file:///workspace/panel/src/routes/settings.js#L42) 通用写入。SMTP 密码、告警 webhook secret、第三方 token 等若经 settings 存则为明文。
- **现状**：settings 表无字段级加密；`routes/settings.js` 审计明细还会把写入值原样存入 `audit_logs.detail`。
- **改动方案**：复用 P1-2 的 `lib/secret-store.js`；在 `seed.js` 定义敏感 key 后缀匹配器 `isSensitiveSettingKey`（命中 `password|passwd|pwd|secret|token|apikey` 后缀，现有默认 key 均不命中、行为零变更）；`setSetting` 命中且非空则存 `enc:v1:` + 密文，空值仍存空明文；`getSetting`/`getSettings` 读出时按 `enc:v1:` 值前缀解密（用值前缀而非 key 判定，避免旧明文行误解密与重复解密），解密失败返回 fallback 并 warn 不崩溃。无需迁移（值前缀标记，不加列）。同时 `routes/settings.js` 审计明细对敏感 key 遮蔽为 `***`，避免明文进入 `audit_logs`。
- **验证**：回归 `unitSettingsEncryption`（独立子进程探针，13 条断言）：敏感 key 读回还原明文、原始落盘不含明文且带 `enc:v1:` 前缀、非敏感 key 明文原样、`getSettings()`/`getSettings(prefix)` 全量解密、写空值不加密、密文损坏返回 fallback 不抛、matcher 命中/误命中判定。回归 97/97 + 冒烟 46/46 通过。
- **本地可验证**：是。
- **风险**：主密钥丢失会导致敏感 setting 不可读 → 解密失败时返回 fallback 并告警，不崩溃；UI 提示重新填写。当前 `SCHEMA` 尚未收录任何敏感 key，加密机制对未来新增的 SMTP/webhook secret/token 自动生效，无需再改 `seed.js`。
- **状态**：已完成（代码已落地，未提交）

### P2-2 logger 输出脱敏过滤器
- **证据**：[panel/src/lib/logger.js:45-56](file:///workspace/panel/src/lib/logger.js#L45-L56) `write` 将 `extra` 直接 `JSON.stringify` 到 `ctx` 字段，无任何脱敏。当前 grep 未发现直接传 payload/result 的调用，但属防御性缺失（未来任意调用方传入含密对象即泄密）。
- **现状**：日志无字段脱敏。
- **改动方案**：新建 [panel/src/lib/scrub.js](file:///workspace/panel/src/lib/scrub.js) 抽出 P0-1 的 `SECRET_KEYS`/`scrubSecrets`（`tasks.js` 改为导入，行为完全不变），并新增 `maskSecrets`（保留 key、把值替换为 `***`，适合日志保留结构）与 `maskStringSecrets`（遮蔽消息串里 `key=value` / `key: value` 形式的密钥值）；`logger.write` 对落盘 entry 的 `msg` 与 `ctx` 以及控制台输出统一脱敏。当前无任何调用方命中 `SECRET_KEYS`，行为零变更，仅为未来泄密兜底。
- **验证**：回归 `unitScrub`（9 条纯函数断言：scrub/mask 递归、数组、消息串多值/引号/不误伤复数）+ `unitLoggerScrub`（子进程探针 5 条：logger 写入 `{password, nested:{token}}` 与含密钥消息，断言落盘行不含明文、保留非敏感字段、消息串被遮蔽）。回归 111/111 + 冒烟 46/46 通过。
- **本地可验证**：是。
- **风险**：极低。脱敏为纯过滤，不改变正常日志结构。
- **状态**：已完成（代码已落地，未提交）

### P2-3 agent 调用失败重试与断连自愈
- **证据**：[panel/src/services/agent.js:43-55](file:///workspace/panel/src/services/agent.js#L43-L55) `callAgent` 无重试；[L70-96](file:///workspace/panel/src/services/agent.js#L70-L96) socket error 仅拒绝当前请求；[L139-145](file:///workspace/panel/src/services/agent.js#L139-L145) 提前关闭返回 `AGENT_UNAVAILABLE`，无重连。
- **现状**：agent 短暂抖动即任务失败，无自愈。
- **改动方案**：在 [agent.js](file:///workspace/panel/src/services/agent.js) 定义幂等读集合 `IDEMPOTENT_READ_OPS`（`system.ping/info/metrics`、`dns.check`、`cert.inspect`、`service.status`、`site.log.tail/usage`），将原 socket 收发逻辑抽为 `callAgentOnce`；`callAgent` 外层对幂等读在收到 `AGENT_UNAVAILABLE`（连接失败/超时/提前关闭）时按指数退避重试 `agentRetryCount` 次（默认 2，共 3 次尝试），`AGENT_REJECTED` / `TASK_CONFLICT` 与所有写操作不重试；每次重试前检查 `signal.aborted`。每次调用新建 socket，故「重连」即重试时新建连接。`config` 新增 `XFMP_AGENT_RETRY` / `XFMP_AGENT_RETRY_BASE_MS`。
- **验证**：回归 `unitAgentRetry`（子进程起假 unix socket agent，按连接序号掐断/响应，3 条断言）：幂等读前 2 次被掐断后第 3 次成功（3 次连接）、写操作仅 1 次连接即失败不重试、幂等读持续失败时重试 3 次后抛 `AGENT_UNAVAILABLE`。回归 114/114 + 冒烟 46/46 通过。**真实 agent 进程的断连自愈时序需真实 VM 环境，沙箱不可达 → BLOCKED。**
- **本地可验证**：部分（重试逻辑已用假 socket 验证；真实断连自愈 BLOCKED）。
- **风险**：写操作重复执行 → 严格区分读/写，仅读重试。
- **状态**：已完成（代码已落地，未提交；真实重连时序 BLOCKED）

### P2-4 失败任务手动重试入口
- **证据**：[panel/src/services/tasks.js](file:///workspace/panel/src/services/tasks.js) 失败任务无 retry 接口，只能由用户重新走原流程提交；`task_secrets` 在任务完成/取消后才清除（P1-2），失败任务的秘密仍保留，具备重试基础。
- **现状**：无重试 API。
- **改动方案**：新增 `POST /api/v1/tasks/:id/retry`（权限 `task:write`），仅允许 `failed`/`cancelled` 状态；复用原 payload 重新排队；秘密若仍在 `task_secrets` 则复用，否则要求前端重传（如 cert.upload 需重新选文件）。
- **验证**：回归测试：构造一个失败任务，调用 retry 断言新任务 queued 并能成功执行。
- **本地可验证**：是。
- **风险**：重试可能重复副作用（如已部分创建的资源）→ 仅对幂等安全的任务类型开放，或文档声明。
- **状态**：已完成（代码已落地，未提交；门禁四项全过：`node --check` 绿、`git diff --check` 干净、回归 122/122、冒烟 46/46）。落地要点：`executeTask` 失败路径不再清除 `task_secrets`（仅成功清除），`retryTask` 解密原任务秘密并迁移到新任务复用，返回 `secretsReused` 标记；新增 `AUDIT_ACTIONS.TASK_RETRY` 与 `admin` 角色的 `task:write` 权限。

### P2-5 备份下载与文件存在性校验
- **证据**：[panel/src/services/backups.js:17-57](file:///workspace/panel/src/services/backups.js#L17-L57) 仅有列表 + 清理，无下载/恢复接口；清理不校验文件是否真实存在。
- **现状**：备份元数据在 DB，但文件可能丢失而 UI 无感知；无法下载备份。
- **改动方案**：新增 `GET /api/v1/backups/:id/download` 流式返回文件（权限 `backup:read` 或复用 `site:read`，沿用 P1-1 决策）；列表接口增加 `fileExists` 字段（`fs.existsSync` 校验，仅标记不报错）。
- **验证**：回归测试：删站备份后，断言列表 `fileExists=true`、download 能取到文件内容；删除文件后断言 `fileExists=false`。
- **本地可验证**：是（stub 会生成真实 tar.gz 文件）。**真实恢复到站点的端到端 BLOCKED**。
- **风险**：大文件流式下载内存 → 用 `fs.createReadStream` 管道，不缓冲全量。
- **状态**：已完成（代码已落地，未提交；门禁四项全过：`node --check` 绿、`git diff --check` 干净、回归 130/130、冒烟 46/46）。落地要点：`mapBackup` 新增 `fileExists`（`fs.existsSync` 仅标记），新增 `getBackup(id)`；`GET /api/v1/backups/:id/download` 用 `createReadStream` 管道流式下发，下载前 `statSync` 校验文件存在性，丢失返回 404。**真实恢复到站点端到端仍为 BLOCKED**（需真实 nginx/站点目录回滚，沙箱不可验）。

---

## 3. P3 — 低优先级（可观测性 / 前端 / 文档 / 增强）

### P3-1 任务队列积压指标与健康检查深度
- **证据**：[panel/src/routes/system.js:23-31](file:///workspace/panel/src/routes/system.js#L23-L31) health 已查 panel/agent/db/uptime，但未暴露 `queued`/`running` 任务数与最老 queued 等待时长。
- **改动方案**：`/metrics` 或 health 详细段增加 `tasks.queued`、`tasks.running`、`tasks.oldestQueuedSec`；超阈值时 health 标记 degraded（不直接 500，避免误伤）。
- **本地可验证**：是（造排队任务断言指标）。
- **状态**：已完成（代码已落地，未提交；门禁四项全过：`node --check` 绿、`git diff --check` 干净、回归 138/138、冒烟 46/46）。落地要点：`taskStats` 新增 `oldestQueuedSec`（最老 queued 任务等待秒数）；新增 `taskQueueDegraded` 纯函数与 `taskHealth` 快照；`/api/v1/system/health` 新增 `tasks.{queued,running,oldestQueuedSec}` 与整体 `status`（ok/degraded），超阈值返回 `degradedReason` 但 HTTP 仍 200；阈值由 `XFMP_TASK_QUEUE_DEGRADED_QUEUED`(默认 10) / `XFMP_TASK_QUEUE_DEGRADED_AGE_SEC`(默认 300) 配置。

### P3-2 前端 XSS 逐处审计
- **证据**：`panel/web/assets/` 下 11 个文件命中 `innerHTML` 模式；[ui.js:83](file:///workspace/panel/web/assets/ui.js#L83) 已用 `esc()` 转义（安全），[ui.js:100](file:///workspace/panel/web/assets/ui.js#L100) `wrap.innerHTML = html` 的 `html` 来源需逐处确认已转义。
- **改动方案**：逐文件审计所有 `innerHTML`/模板拼接，对动态内容统一走 `esc()`；移除不必要的 `innerHTML` 赋值改用 `textContent`。
- **本地可验证**：部分（静态审计；**真实浏览器 XSS 验证 BLOCKED**）。
- **状态**：已完成（静态审计已落地，未提交；门禁四项全过：`node --check` 绿、`git diff --check` 干净、回归 146/146、冒烟 46/46）。审计结论：11 个文件 39 处 `innerHTML` 中所有用户/API 可控字符串均经 `esc()` 转义，**未发现可利用 XSS**。修复 `openModal`/`openDrawer` 的 subtitle 契约不一致（统一为「title 自动转义、subtitle/body/footer 为原始 HTML 由调用方转义」并加 JSDoc 警示）；修复 2 处因此导致的双重转义显示 bug（账号对话框 subtitle、站点详情抽屉 title）；补转 `issueCert` 模态 subtitle 的 `site.domain`；对 agent/服务端可控但未转义的插值（loadavg、daysLeft、progress）补 `esc()` 纵深防御；回归新增 `unitEsc` 8 条断言锁定转义原语。**真实浏览器 XSS 验证仍为 BLOCKED**（沙箱无浏览器）。

### P3-3 审计日志导出与保留期清理
- **证据**：审计日志仅存 DB（`audit_logs` 表），无导出接口；`server.js` 定时清理未见审计保留期配置（仅有任务/备份/会话清理）。
- **改动方案**：新增 `GET /api/v1/audit/export`（CSV/JSONL 流式，权限 `audit:read`）；新增设置 `audit.retentionDays`，定时清理过期审计。
- **本地可验证**：是（断言导出内容、清理生效）。
- **状态**：已完成（未提交；门禁四项全过：`node --check` 绿、`git diff --check` 干净、回归 158/158、冒烟 46/46）。落地要点：① 新增 `GET /api/v1/audit/export`（[routes/logs.js](file:///workspace/panel/src/routes/logs.js)，`perm('audit:read')`），支持 `format=csv|jsonl` 与 `action/actor/result/from/to` 过滤，用 `StatementSync.iterate()` 逐行流式写响应不缓冲全量（[services/audit.js](file:///workspace/panel/src/services/audit.js) `streamAuditExport`）；② 新增权限 `audit:read` 并授予 admin/operator/viewer（[shared/protocol.js](file:///workspace/shared/protocol.js)，owner 持 `*`）；③ 发现 `cleanupAuditLogs()` 早已接入 server.js 12h 定时清理（原证据已过时），补齐其读取 settings 表覆盖：`ops.auditRetentionDays` 覆盖 `config.auditRetentionDays`（默认 180），与 `ops.taskRetentionDays`/`ops.backupRetentionDays` 同命名空间；④ 设置白名单与前端输入同步（[routes/settings.js](file:///workspace/panel/src/routes/settings.js)、[web settings.js](file:///workspace/panel/web/assets/views/settings.js)）。回归新增 12 条断言：导出 CSV 表头/内容/权限 401、JSONL 逐行可解析、action 前缀过滤（8 条集成）+ 保留期覆盖清理生效（4 条单元探针）。

### P3-4 文档同步（API / DATABASE）
- **证据**：P0/P1 新增了 `GET /api/v1/backups`、`task_secrets` 表、`master.key`、`task_secrets` 加密机制，但 [docs/API.md](file:///workspace/docs/API.md)、[docs/DATABASE.md](file:///workspace/docs/DATABASE.md)、[docs/OPERATIONS.md](file:///workspace/docs/OPERATIONS.md) 未同步。
- **改动方案**：把新增接口、表、密钥文件、环境变量（`XFMP_SECRET_KEY`、`XFMP_TASK_CONCURRENCY`）写入对应文档。
- **本地可验证**：人工核对（无自动化）；门禁四项确认无回归。
- **状态**：已完成（未提交；门禁四项全过：`git diff --check` 干净、回归 158/158、冒烟 46/46）。落地要点：[API.md](file:///workspace/docs/API.md) 新增 `POST /tasks/:id/retry`、`GET /backups`、`GET /backups/:id/download`、`GET /audit/export`（CSV/JSONL 流式 + 过滤），更新 `/system/health` 响应（`status`/`tasks`/`degradedReason`），§9 补充任务队列降级与 agent 重试限流行；[DATABASE.md](file:///workspace/docs/DATABASE.md) 新增 `task_secrets` 表（2.15）与 ER 关系，更新审计清理策略；[OPERATIONS.md](file:///workspace/docs/OPERATIONS.md) 新增 `ops.auditRetentionDays` 设置行、健康检查 degraded 说明、失败任务重试指引、审计归档导出，以及敏感设置加密落盘 / `scrub.js` 日志脱敏 / 可调环境变量（`XFMP_AGENT_RETRY*`、`XFMP_TASK_QUEUE_DEGRADED_*`、`XFMP_AUDIT_RETENTION_DAYS`）速查表。

---

## 4. 验证策略总览

- **单元层**：`tests/regression.mjs` 新增断言（无外部依赖，CI 友好）。
- **集成层**：stub agent 起临时面板，覆盖端到端（已具备 `startPanel`/`stopPanel` 夹具，支持重启场景）。
- **冒烟回归**：每次改动后必须重跑 `tests/run.mjs`（46 项）确认无回归。
- **门禁**：`node --check` 全量 + `git diff --check` 空白检查 + 回归全绿 + 冒烟全绿，四项全过才算该条目「已完成」。

## 5. BLOCKED 矩阵（本沙箱无法验证，须真实环境）

| 场景 | 涉及条目 | 原因 |
|------|----------|------|
| agent unix socket 真实断连/重连时序 | P2-3 | 沙箱无 systemd 托管的真实 agent 进程生命周期 |
| 备份恢复到真实站点端到端 | P2-5 | 需真实 nginx/站点目录回滚 |
| SMTP / webhook 告警真实发送 | P2-1（若含告警 secret） | 需外部服务 |
| 前端真实浏览器 XSS | P3-2 | 需浏览器环境 |
| 任务超时在真实长任务下的误杀评估 | P1-1 | 需真实大站点备份耗时数据 |
| 真实 VM / systemd / nginx / certbot | 全部 | 沙箱环境限制 |

---

## 6. 续跑指针

**全部条目已完成（P1-1 → P3-4），本路线图无剩余未完成项。** 真实环境验证项见第 5 节 BLOCKED 矩阵。

路线图已全部完成。后续若新增条目，在此处续写指针；每项仍按「定位 → 只改其范围 → 跑门禁四项 → 更新状态机与指针」的节奏推进。

已完成：P1-1（任务执行超时兜底）、P1-2（单用户并发会话上限 + 绝对最大存活期）、P1-3（改密/禁用撤销其它会话，行为固化）、P2-1（settings 敏感字段加密落盘 + 审计明细遮蔽）、P2-2（logger 输出脱敏过滤器）、P2-3（agent 调用失败重试与断连自愈，真实重连时序 BLOCKED）、P2-4（失败任务手动重试入口 + 失败任务秘密保留以供复用）、P2-5（备份下载流式端点 + 列表 fileExists 标记，真实恢复到站点端到端 BLOCKED）、P3-1（任务队列积压指标 + health degraded 标记）、P3-2（前端 XSS 逐处审计 + openModal/openDrawer subtitle 契约统一，真实浏览器 XSS 验证 BLOCKED）、P3-3（审计日志导出端点 GET /api/v1/audit/export + 保留期 settings 覆盖清理）、P3-4（文档同步：API / DATABASE / OPERATIONS 全量补齐）。
