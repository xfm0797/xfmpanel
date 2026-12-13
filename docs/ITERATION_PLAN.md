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
- **改动方案**：`executeTask` 用 `Promise.race` 包一层可配置超时（`config.taskTimeoutMinutes`，默认 30），超时则标记任务 `failed`、记录 `EXEC_TIMEOUT`、释放槽、清理秘密；复用 P0-3 的进程组 kill 语义确保 agent 侧子进程也被终止。
- **验证**：stub 增加一个永不返回的测试 handler（或用 `runtime.install` 模拟卡死），断言超时后任务变 failed、并发槽释放、无残留进程。加入 `tests/regression.mjs`。
- **本地可验证**：是。
- **风险**：长任务（大站点备份）可能被误杀 → 超时做成可配置 + 按任务类型可覆盖（备份类给更长默认）。
- **状态**：未开始

### P1-2 单用户并发会话上限 + 绝对最大存活期
- **证据**：[panel/src/services/sessions.js:19-32](file:///workspace/panel/src/services/sessions.js#L19-L32) 创建会话不限制并发数；[L48-55](file:///workspace/panel/src/services/sessions.js#L48-L55) `touchSession` 滑动续期，理论上只要持续活跃就可无限延长。
- **现状**：单用户可建立无限会话；会话无绝对生命周期上限。
- **改动方案**：新增设置 `security.maxSessionsPerUser`（默认 5），`createSession` 超限时踢掉最旧会话；新增 `security.sessionAbsoluteMaxHours`（默认 7×24），自 `created_at` 起硬上限，到期即使活跃也强制失效（`touchSession`/`sessionLoader` 校验）。
- **验证**：回归测试：连续登录 6 次断言最早会话失效；把会话 `created_at` 改到绝对上限外断言 401。
- **本地可验证**：是。
- **风险**：踢最旧会话可能中断合法长任务 → 踢会话不取消其进行中的任务（任务与会话解耦），仅登出。
- **状态**：未开始

### P1-3 登录/改密时撤销同用户其它设备会话
- **证据**：[sessions.js:63-74](file:///workspace/panel/src/services/sessions.js#L63-L74) `revokeUserSessions` 已存在；但 [routes/auth.js](file:///workspace/panel/src/routes/auth.js) 登录与改密流程未调用它。
- **现状**：改密后旧设备仍持有效会话（直到自然过期）。
- **改动方案**：改密成功后调用 `revokeUserSessions(userId, exceptCurrentSessionId)`；登录可选配置「单设备登录」时踢其它。改密必须踢（安全基线）。
- **验证**：回归测试：设备 A、B 登录，A 改密后断言 B 的会话 401、A 仍有效。
- **本地可验证**：是。
- **风险**：低。需确认 `revokeUserSessions` 支持排除当前会话参数（若不支持则小改签名）。
- **状态**：未开始

---

## 2. P2 — 中优先级（数据保护 / 可靠性增强 / 防御性）

### P2-1 settings 敏感字段加密落盘
- **证据**：[panel/src/db/seed.js:92](file:///workspace/panel/src/db/seed.js#L92) `setSetting(key, value)` 把 value 直接 `String(value)` 明文入库；[routes/settings.js:42](file:///workspace/panel/src/routes/settings.js#L42) 通用写入。SMTP 密码、告警 webhook secret、第三方 token 等若经 settings 存则为明文。
- **现状**：settings 表无字段级加密。
- **改动方案**：复用 P1-2 的 `lib/secret-store.js`；定义敏感 key 前缀/名单（如 `smtp.password`、`alert.*.secret`、`*.token`），`setSetting` 命中则加密存、`getSetting` 命中则解密读；迁移加一列或用值前缀标记密文（如 `enc:` 前缀，避免旧值误判）。
- **验证**：回归测试：写入敏感 setting，断言 DB 原文不含明文、读取还原正确；非敏感 setting 行为不变。
- **本地可验证**：是。
- **风险**：主密钥丢失会导致敏感 setting 不可读 → 解密失败时返回 null 并告警，不崩溃；UI 提示重新填写。
- **状态**：未开始

### P2-2 logger 输出脱敏过滤器
- **证据**：[panel/src/lib/logger.js:45-56](file:///workspace/panel/src/lib/logger.js#L45-L56) `write` 将 `extra` 直接 `JSON.stringify` 到 `ctx` 字段，无任何脱敏。当前 grep 未发现直接传 payload/result 的调用，但属防御性缺失（未来任意调用方传入含密对象即泄密）。
- **现状**：日志无字段脱敏。
- **改动方案**：把 P0-1 的 `scrubSecrets`/`SECRET_KEYS` 抽到共享（`shared/` 或 `panel/src/lib/`），logger `write` 对 `extra` 深拷贝后递归脱敏再序列化；同时对 `message` 字符串做 key=value 形式的密钥值遮蔽。
- **验证**：单元测试：logger 传入 `{ password: 'x', nested: { token: 'y' } }`，断言落盘行不含原值。
- **本地可验证**：是。
- **风险**：极低。脱敏为纯过滤，不改变正常日志结构。
- **状态**：未开始

### P2-3 agent 调用失败重试与断连自愈
- **证据**：[panel/src/services/agent.js:43-55](file:///workspace/panel/src/services/agent.js#L43-L55) `callAgent` 无重试；[L70-96](file:///workspace/panel/src/services/agent.js#L70-L96) socket error 仅拒绝当前请求；[L139-145](file:///workspace/panel/src/services/agent.js#L139-L145) 提前关闭返回 `AGENT_UNAVAILABLE`，无重连。
- **现状**：agent 短暂抖动即任务失败，无自愈。
- **改动方案**：`callAgent` 对幂等读操作（health/metrics）做 2-3 次退避重试；socket 断连后建立延迟重连（避免 hot loop），重连成功前队列化请求或快速失败。写操作是否重试需评估幂等性（默认不重试写，避免重复执行）。
- **验证**：本地可模拟 socket 文件临时不可用，断言读操作重试后成功、写操作快速失败。**真实重连时序需真实环境**。
- **本地可验证**：部分（重试逻辑可 stub 验证；真实断连自愈 BLOCKED）。
- **风险**：写操作重复执行 → 严格区分读/写，仅读重试。
- **状态**：未开始

### P2-4 失败任务手动重试入口
- **证据**：[panel/src/services/tasks.js](file:///workspace/panel/src/services/tasks.js) 失败任务无 retry 接口，只能由用户重新走原流程提交；`task_secrets` 在任务完成/取消后才清除（P1-2），失败任务的秘密仍保留，具备重试基础。
- **现状**：无重试 API。
- **改动方案**：新增 `POST /api/v1/tasks/:id/retry`（权限 `task:write`），仅允许 `failed`/`cancelled` 状态；复用原 payload 重新排队；秘密若仍在 `task_secrets` 则复用，否则要求前端重传（如 cert.upload 需重新选文件）。
- **验证**：回归测试：构造一个失败任务，调用 retry 断言新任务 queued 并能成功执行。
- **本地可验证**：是。
- **风险**：重试可能重复副作用（如已部分创建的资源）→ 仅对幂等安全的任务类型开放，或文档声明。
- **状态**：未开始

### P2-5 备份下载与文件存在性校验
- **证据**：[panel/src/services/backups.js:17-57](file:///workspace/panel/src/services/backups.js#L17-L57) 仅有列表 + 清理，无下载/恢复接口；清理不校验文件是否真实存在。
- **现状**：备份元数据在 DB，但文件可能丢失而 UI 无感知；无法下载备份。
- **改动方案**：新增 `GET /api/v1/backups/:id/download` 流式返回文件（权限 `backup:read` 或复用 `site:read`，沿用 P1-1 决策）；列表接口增加 `fileExists` 字段（`fs.existsSync` 校验，仅标记不报错）。
- **验证**：回归测试：删站备份后，断言列表 `fileExists=true`、download 能取到文件内容；删除文件后断言 `fileExists=false`。
- **本地可验证**：是（stub 会生成真实 tar.gz 文件）。**真实恢复到站点的端到端 BLOCKED**。
- **风险**：大文件流式下载内存 → 用 `fs.createReadStream` 管道，不缓冲全量。
- **状态**：未开始

---

## 3. P3 — 低优先级（可观测性 / 前端 / 文档 / 增强）

### P3-1 任务队列积压指标与健康检查深度
- **证据**：[panel/src/routes/system.js:23-31](file:///workspace/panel/src/routes/system.js#L23-L31) health 已查 panel/agent/db/uptime，但未暴露 `queued`/`running` 任务数与最老 queued 等待时长。
- **改动方案**：`/metrics` 或 health 详细段增加 `tasks.queued`、`tasks.running`、`tasks.oldestQueuedSec`；超阈值时 health 标记 degraded（不直接 500，避免误伤）。
- **本地可验证**：是（造排队任务断言指标）。
- **状态**：未开始

### P3-2 前端 XSS 逐处审计
- **证据**：`panel/web/assets/` 下 11 个文件命中 `innerHTML` 模式；[ui.js:83](file:///workspace/panel/web/assets/ui.js#L83) 已用 `esc()` 转义（安全），[ui.js:100](file:///workspace/panel/web/assets/ui.js#L100) `wrap.innerHTML = html` 的 `html` 来源需逐处确认已转义。
- **改动方案**：逐文件审计所有 `innerHTML`/模板拼接，对动态内容统一走 `esc()`；移除不必要的 `innerHTML` 赋值改用 `textContent`。
- **本地可验证**：部分（静态审计；**真实浏览器 XSS 验证 BLOCKED**）。
- **状态**：未开始

### P3-3 审计日志导出与保留期清理
- **证据**：审计日志仅存 DB（`audit_logs` 表），无导出接口；`server.js` 定时清理未见审计保留期配置（仅有任务/备份/会话清理）。
- **改动方案**：新增 `GET /api/v1/audit/export`（CSV/JSONL 流式，权限 `audit:read`）；新增设置 `audit.retentionDays`，定时清理过期审计。
- **本地可验证**：是（断言导出内容、清理生效）。
- **状态**：未开始

### P3-4 文档同步（API / DATABASE）
- **证据**：P0/P1 新增了 `GET /api/v1/backups`、`task_secrets` 表、`master.key`、`task_secrets` 加密机制，但 [docs/API.md](file:///workspace/docs/API.md)、[docs/DATABASE.md](file:///workspace/docs/DATABASE.md)、[docs/OPERATIONS.md](file:///workspace/docs/OPERATIONS.md) 未同步。
- **改动方案**：把新增接口、表、密钥文件、环境变量（`XFMP_SECRET_KEY`、`XFMP_TASK_CONCURRENCY`）写入对应文档。
- **本地可验证**：人工核对（无自动化）。
- **状态**：未开始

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

**下一条未完成项：P1-1（任务执行超时兜底）。**

续跑时：定位 P1-1 → 只改其涉及范围 → 跑门禁四项 → 将 P1-1 状态更新为「已完成」并记录提交号 → 指针下移到 P1-2。
