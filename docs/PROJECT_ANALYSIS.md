# XFMPanel 项目分析报告

- **报告日期**：2026-12-13
- **分析对象**：XFMPanel 1.0.1
- **分析方式**：静态代码审查、模块调用链梳理、JavaScript 语法检查、隔离环境下的端到端冒烟测试、无破坏性的路径安全小实验
- **分析范围**：面板进程、任务系统、SQLite 数据层、root agent、共享协议与渲染器、原生前端、部署脚本、测试与发布流程
- **未覆盖范围**：真实 Debian/Ubuntu VPS 上的 apt、nginx、PHP-FPM、systemd、certbot 集成测试，以及生产数据取证

## 1. 执行摘要

XFMPanel 是一个面向 VPS 的轻量主机管理面板。项目采用零第三方运行时依赖的 Node.js 架构，将非特权的 Web 面板与 root 系统操作分离，通过 Unix Socket、HMAC 签名、操作白名单和参数二次校验建立特权边界。SQLite 承担业务状态、任务、事件、会话和审计数据的持久化，前端使用原生 HTML/CSS/JavaScript，无需构建。

整体设计方向合理，以下基础值得保留：

1. panel 与 agent 的权限分离明确。
2. 面板与 agent 共享协议、参数约定和配置渲染器，降低配置预览与实际落盘不一致的概率。
3. 长操作通过持久化任务异步执行，并提供事件流、告警和审计能力。
4. agent 使用 argv 形式启动命令，不经过 shell，并对操作类型和参数实施白名单校验。
5. 业务状态变更与任务入队在多个关键路径上使用 SQLite 事务。

当前主要改进重点不是引入框架或增加依赖，而是强化现有边界：

- 敏感数据不应进入可公开查询的通用任务 DTO。
- root 文件操作必须抵御符号链接和目录替换。
- 面板超时、进程重启与 agent 实际操作之间需要可靠的对账机制。
- nginx/PHP 配置应用与删除需要完整的补偿和回滚。
- stub 冒烟测试之外，需要真实特权操作的系统集成测试。

## 2. 技术栈

| 层次 | 技术与约定 | 代码依据 | 评价 |
| --- | --- | --- | --- |
| 运行时 | Node.js `>=22.5.0`，ES Modules | [package.json](../package.json#L6-L18) | 零第三方运行时依赖，部署轻量；最低版本兼容性仍需实测 |
| Web 服务 | 原生 `node:http`，自实现路由、中间件、Cookie、SSE、静态资源和错误信封 | [http.js](../panel/src/lib/http.js#L91-L197) | 能力集中、依赖少，但需要自行承担框架级安全与边界测试 |
| 数据库 | SQLite `DatabaseSync`，WAL、`synchronous=NORMAL`、外键、busy timeout、statement 缓存 | [index.js](../panel/src/db/index.js#L16-L67) | 适合单进程低并发面板；同步 I/O 对事件循环的影响需要压测 |
| 数据迁移 | 按文件名顺序执行 SQL，记录 `schema_migrations`，单迁移事务 | [migrate.js](../panel/src/db/migrate.js#L16-L55) | 简单明确；目前主要 schema 集中在初始迁移中 |
| 面板业务 | 原生 JavaScript 服务层与 REST 路由 | [routes/index.js](../panel/src/routes/index.js)、[services/sites.js](../panel/src/services/sites.js#L1-L22) | 模块职责较清晰，服务层负责意图和状态，agent 负责系统变更 |
| 异步任务 | SQLite 队列、内存运行集合、定时轮询、事件表、SSE 订阅 | [tasks.js](../panel/src/services/tasks.js#L20-L58) | 可恢复、可观察；超时和重启后的真实操作对账不足 |
| 前后端交互 | 原生 fetch、EventSource，统一 JSON 响应和 SSE 任务日志 | [api.js](../panel/web/assets/api.js)、[tasks.js](../panel/src/routes/tasks.js#L29-L77) | 无构建步骤，适合轻量部署 |
| 前端 | 原生 HTML/CSS/JavaScript，按视图拆分模块，统一 HTML 转义辅助函数 | [ui.js](../panel/web/assets/ui.js#L1-L12)、[views/sites.js](../panel/web/assets/views/sites.js) | 依赖少；大量使用 `innerHTML`，仍需完整的 DOM XSS 审查 |
| panel/agent 协议 | Unix Socket、换行分隔 JSON 帧、协议版本、HMAC-SHA256、时间窗和 nonce 防重放 | [protocol.js](../shared/protocol.js#L10-L50)、[security.js](../agent/src/lib/security.js#L19-L47) | 信任边界清晰；协议版本协商与操作状态恢复可继续完善 |
| 特权命令 | `spawn(cmd, argv)`，不经过 shell，支持超时与逐行输出 | [exec.js](../agent/src/lib/exec.js#L24-L88) | 降低命令注入风险；缺少输出上限与可靠取消语义 |
| 系统环境 | Debian/Ubuntu、apt、systemd、nginx、PHP-FPM、MariaDB、Redis、Node.js | [distro.js](../agent/src/lib/distro.js#L8-L32)、[runtime.js](../agent/src/ops/runtime.js#L73-L245) | 面向明确平台，避免无声明地支持过多发行版 |
| 证书 | certbot HTTP-01 webroot，支持 ACME 签发/续期/吊销及手动 PEM 上传 | [cert.js](../agent/src/ops/cert.js#L67-L272) | 功能完整；上传私钥的任务持久化方式需要调整 |
| 认证与授权 | scrypt 密码散列、哈希会话令牌、CSRF、Origin 校验、IP 限流、角色权限矩阵 | [crypto.js](../panel/src/lib/crypto.js#L7-L32)、[security.js](../panel/src/http/security.js#L16-L119) | 基础措施较完整；登录节流和滑动会话仍需行为测试 |
| 部署 | Bash 安装脚本、systemd 单元、可选 nginx TLS 反代、logrotate | [install.sh](../deploy/install.sh)、[xfmpanel-panel.service](../deploy/systemd/xfmpanel-panel.service#L8-L31) | 自动化程度较高；公网明文 HTTP 模式应进一步收紧 |
| 测试与发布 | 单文件端到端冒烟脚本、GitHub Actions tag release | [run.mjs](../tests/run.mjs#L1-L18)、[release.yml](../.github/workflows/release.yml#L14-L45) | 有主链路回归能力，但缺单元测试、真实 agent 集成测试和常规 CI 门禁 |

## 3. 模块与信任边界

```text
浏览器
  │ HTTP / HTTPS
  ▼
panel（非 root）
  ├─ HTTP 内核、静态资源、SSE
  ├─ 会话、CSRF、限流、RBAC、审计
  ├─ 站点 / 环境 / 证书 / 用户 / 告警服务
  ├─ SQLite：业务状态、任务、事件、会话、审计
  └─ 任务 worker 与定时巡检
          │ Unix Socket + HMAC + NDJSON 帧
          ▼
agent（root）
  ├─ 验签、防重放、op 白名单、参数二次校验
  ├─ system / service / runtime / site / cert 操作
  └─ spawn argv → apt / systemctl / nginx / certbot / tar

shared
  ├─ 协议和状态定义
  ├─ 路径与输入校验
  └─ nginx / PHP-FPM 纯函数渲染器
```

关键入口：

- 面板启动：[server.js](../panel/src/server.js#L30-L53)
- agent 启动：[agent.js](../agent/src/agent.js#L153-L192)
- 数据库打开与迁移：[index.js](../panel/src/db/index.js#L16-L67)
- agent 操作注册：[ops/index.js](../agent/src/ops/index.js#L11-L22)
- 共享协议和权限矩阵：[protocol.js](../shared/protocol.js#L21-L115)

## 4. 核心流程

### 4.1 面板启动流程

1. 创建数据与日志目录。
2. 打开 SQLite，设置 WAL、外键和 busy timeout，执行迁移。
3. 写入默认设置；无用户时创建初始 owner。
4. 创建 HTTP 应用，注册全局中间件和资源路由。
5. 监听 HTTP 端口。
6. 启动任务 worker、证书/清理调度器和指标采样器。
7. 调用 `system.ping` 检查 agent 健康状态。

依据：[server.js](../panel/src/server.js#L30-L56)、[server.js](../panel/src/server.js#L74-L118)。

### 4.2 API 请求生命周期

典型 API 请求依次经过：

1. URL、查询参数、Cookie 和请求上下文构建。
2. 路由匹配和 JSON 请求体解析。
3. 会话加载，无效会话清理 Cookie。
4. API IP 限流。
5. 非安全方法的 Origin/Referer 与 CSRF Token 校验。
6. 注册响应结束后的审计写入。
7. 路由级登录和权限检查。
8. 服务层执行校验、数据库变更或任务入队。
9. 返回统一 JSON，或建立 SSE 流。

依据：[http.js](../panel/src/lib/http.js#L240-L345)、[security.js](../panel/src/http/security.js#L16-L119)。

### 4.3 创建站点流程

1. `POST /api/v1/sites` 要求 `site:write`。
2. 面板检查 nginx/PHP 就绪状态，规范化域名、slug、应用类型和站点设置。
3. 在一个 SQLite 事务中写入 `sites`、`site_domains` 和 `site.create` 任务。
4. 任务 worker 原子认领排队任务，状态由 `queued` 变为 `running`。
5. 面板渲染并检查 vhost/pool，再调用 agent 的 `site.apply`。
6. agent 独立校验 spec，创建或复用站点系统用户，初始化目录。
7. agent 写入 vhost 和 PHP pool，建立或移除启用软链。
8. 执行 `nginx -t`，随后 reload nginx 和 PHP-FPM。
9. 面板更新站点状态；若选择 ACME，则继续证书申请和第二次配置应用。
10. 任务事件写库并通过 SSE 推送；失败时更新 `last_error` 和告警。

依据：[sites.js](../panel/src/services/sites.js#L191-L253)、[handlers.js](../panel/src/services/handlers.js#L185-L236)、[site.js](../agent/src/ops/site.js#L273-L293)。

### 4.4 证书签发、续期与上传流程

**ACME 签发/续期：**

1. 路由或服务层创建证书意图和任务。
2. worker 执行 DNS 预检，调用 certbot webroot 签发或续期。
3. agent 检查证书文件并解析有效期、签发者和 SAN。
4. 面板更新证书状态、路径和有效期。
5. 重新应用站点 vhost，使 nginx 使用新证书。
6. 定时巡检根据有效期更新 `issued/expiring/expired`，满足条件时自动入队续期。

**手动上传：**

1. 面板检查 PEM 基本格式和域名归属。
2. 当前实现把证书、私钥和链写入任务 payload。
3. agent 使用 Node crypto 解析证书和私钥，检查有效期、域名覆盖和密钥匹配。
4. agent 写入证书文件，其中私钥权限设为 `0600`。
5. 面板更新证书记录并应用站点配置。

依据：[certs.js](../panel/src/services/certs.js#L169-L217)、[handlers.js](../panel/src/services/handlers.js#L317-L457)、[cert.js](../agent/src/ops/cert.js#L203-L271)。

### 4.5 运行环境安装流程

1. 面板检查组件和版本是否属于 catalog。
2. 运行时记录进入 `installing`，同时创建任务。
3. agent 检测发行版，使用 apt 安装软件包。
4. 根据组件写入 nginx、PHP、MariaDB 或 Redis 基线配置。
5. 启用并检查 systemd 服务。
6. 面板将运行时更新为 `active`，必要时设置默认版本。
7. 失败时更新运行时错误并生成告警。

依据：[runtimes.js](../panel/src/services/runtimes.js#L58-L101)、[handlers.js](../panel/src/services/handlers.js#L112-L169)、[runtime.js](../agent/src/ops/runtime.js#L73-L245)。

### 4.6 任务事件与取消流程

- 每个任务事件同时写入 `task_events` 和内存监听器。
- SSE 先返回历史事件，再发送增量事件，并提供心跳和结束兜底。
- 仅 `queued` 任务允许取消；运行中的 apt、certbot 等任务不允许由面板直接取消。
- 取消排队任务时，服务层尝试把关联站点、运行时或证书迁移到可观察状态。
- 已完成任务按保留期清理，并同步清理孤立事件。

依据：[tasks.js](../panel/src/services/tasks.js#L107-L183)、[tasks.js](../panel/src/routes/tasks.js#L29-L83)。

### 4.7 删除与备份流程

1. 站点进入 `deleting` 并创建 `site.remove` 任务。
2. 若启用删除前备份，worker 先调用 `site.backup` 并写入备份记录。
3. 备份失败时，当前实现记录警告并继续删除。
4. agent 删除 vhost、软链和 PHP pool，校验并重载 nginx。
5. 根据 `keepFiles` 决定是否结束站点进程、删除站点文件和系统用户。
6. 面板删除证书、域名和站点数据库记录。

依据：[sites.js](../panel/src/services/sites.js#L374-L393)、[handlers.js](../panel/src/services/handlers.js#L265-L297)、[site.js](../agent/src/ops/site.js#L295-L359)。

### 4.8 停止与重启恢复流程

- 收到退出信号后，面板停止 worker 轮询、指标和调度器，关闭 HTTP 服务并关闭数据库。
- 当前 `stopWorker` 只清理定时器，没有等待已经开始的任务完成。
- 下次启动时，所有数据库中仍为 `running` 的任务会被标记为 `failed`。
- 中间态运行时和站点会被迁移到失败或异常状态。

该机制可以避免任务永久显示为运行中，但不能证明 agent 实际操作已经停止，因此需要重点验证状态对账风险。

依据：[server.js](../panel/src/server.js#L58-L71)、[tasks.js](../panel/src/services/tasks.js#L302-L356)。

## 5. 已确认的代码事实

以下事项已有明确代码证据，不应再归类为纯粹猜测：

1. **任务 API 暴露原始 payload/result。** 上传证书的私钥进入 payload，viewer 具备任务读取权限。
2. **日志尾部读取会跟随符号链接。** 已通过 `/tmp` 小实验确认可读取目录外文件。
3. **agent 操作没有随面板客户端超时自动取消。** 面板超时只结束自身等待和 Socket。
4. **PHP pool 没有包含在 nginx 校验失败后的完整回滚中。** PHP-FPM reload 失败也允许继续返回成功。
5. **删除前备份失败会继续执行删除。** 删除流程不是 fail-closed。
6. **命令 stdout/stderr 没有总量上限。** 即使上层限制日志条数，底层仍持续累积完整输出。
7. **当前自动化测试主要覆盖 stub agent。** 发布 workflow 未设置测试门禁。
8. **删除站点会级联删除其备份元数据。** 备份记录引用站点并配置 `ON DELETE CASCADE`，而删除处理器先写备份记录再删除站点：[handlers.js](../panel/src/services/handlers.js#L270-L289)、[001_init.sql](../panel/src/db/migrations/001_init.sql#L197-L206)。

## 6. 待验证风险清单

### R1：只读角色可获取历史私钥或服务密码

- **优先级**：P0
- **状态**：代码路径已确认；已有安装中的实际暴露范围待验证。
- **证据**：[certs.js](../panel/src/services/certs.js#L189-L216)、[tasks.js](../panel/src/services/tasks.js#L66-L84)、[tasks.js](../panel/src/routes/tasks.js#L15-L27)、[protocol.js](../shared/protocol.js#L99-L112)。
- **风险**：上传证书私钥进入任务 payload；Redis 安装密码可能进入任务 result。拥有 `task:read` 的 viewer 可读取任务列表和详情。
- **待验证内容**：
  1. 以 viewer 身份调用任务列表和详情，确认实际响应字段。
  2. 检查现有 SQLite 历史任务是否已包含 `keyPem`、`credentials` 或其他敏感值。
  3. 检查日志、审计详情和备份中是否出现二次扩散。
- **建议验证方法**：在隔离环境创建 owner 与 viewer，上传测试证书、安装测试 Redis，再分别比较两种角色可见的 API 响应；不要直接使用生产私钥。
- **修复方向**：公开任务 DTO 使用字段白名单；私钥改用一次性临时文件句柄；清理历史数据并轮换已暴露秘密。

### R2：root 日志读取的生产可利用性

- **优先级**：P1
- **状态**：越界读取原语已复现；生产触发条件待验证。
- **证据**：[site.js](../agent/src/ops/site.js#L160-L169)、[site.js](../agent/src/ops/site.js#L412-L425)、[fs-safe.js](../agent/src/lib/fs-safe.js#L112-L123)。
- **风险**：站点系统用户或以其身份运行的进程若能在日志目录创建符号链接，具有 `log:read` 的面板用户可能通过 agent 读取链接目标。
- **待验证内容**：
  1. 真实部署中站点用户可通过哪些实际路径写日志目录。
  2. PHP `open_basedir`、nologin、部署方式等是否限制攻击前置条件。
  3. nginx/PHP-FPM 对符号链接日志文件的创建和 reopen 行为。
- **建议验证方法**：仅在一次性 VM 中，以站点用户创建指向无害测试文件的链接，通过日志 API 验证响应；同时测试目录自身被替换的情况。
- **修复方向**：`O_NOFOLLOW` + `fstat` + realpath 双重约束，并覆盖所有 root 文件写操作。

### R3：面板超时或重启后，agent 操作仍在改变系统

- **优先级**：P1
- **状态**：代码风险明确；不同操作的实际结果待验证。
- **证据**：[agent.js](../panel/src/services/agent.js#L70-L87)、[agent.js](../agent/src/agent.js#L121-L145)、[tasks.js](../panel/src/services/tasks.js#L302-L356)。
- **风险**：数据库任务显示失败，实际 apt、certbot、tar 或配置操作稍后成功，造成状态漂移和错误重试。
- **待验证内容**：
  1. 客户端断开后子进程是否继续，是否留下 apt/dpkg 锁或部分文件。
  2. 面板重启后 agent 是否完成旧操作。
  3. 用户重试是否会产生重复签发、重复安装或配置覆盖。
- **建议验证方法**：在 VM 中使用受控长任务，分别模拟客户端超时、panel SIGTERM、agent SIGTERM 和主机重启，记录任务表、进程树、文件和服务最终状态。
- **修复方向**：持久化 agent operation 状态、支持按 operation ID 查询和幂等重试；未知结果先进入 `reconciling`，不要直接当作最终失败。

### R4：备份超时与删除并发导致数据损失

- **优先级**：P1
- **状态**：静态路径已确认；真实时序和影响待验证。
- **证据**：面板默认超时为 15 分钟：[config.js](../panel/src/config.js#L76-L81)；tar 超时为 30 分钟：[site.js](../agent/src/ops/site.js#L362-L379)；备份失败继续删除：[handlers.js](../panel/src/services/handlers.js#L265-L296)。
- **风险**：备份仍在运行时面板开始删除；当 `keepFiles=false` 时，tar 与文件删除可能并发。
- **待验证内容**：备份不完整时是否仍被记录为成功、删除是否开始、任务和备份元数据最终状态是什么。
- **建议验证方法**：使用大数据集或受控慢速备份，在测试 VM 中触发面板超时，全程观察 tar、删除操作和备份完整性。
- **修复方向**：备份结果未知或失败时禁止继续破坏性删除；按 op 设置一致的超时与取消策略。

### R5：配置应用失败后，磁盘配置与数据库状态不一致

- **优先级**：P1
- **状态**：回滚缺口已确认；真实服务影响待验证。
- **证据**：[site.js](../agent/src/ops/site.js#L223-L270)。
- **风险**：新 PHP pool 残留、后续 PHP-FPM reload 才暴露故障；PHP reload 失败但任务仍成功；nginx reload 失败后数据库仍可能进入错误中间态。
- **待验证内容**：
  1. nginx 校验失败后 pool 是否残留。
  2. 非法 pool 在后续 reload/restart 时的影响。
  3. PHP-FPM reload 失败时任务与站点状态是否仍显示成功/active。
- **建议验证方法**：在 VM 中分别注入 nginx 语法错误、PHP pool 语法错误和 reload 失败，比较操作前后文件哈希、软链、服务状态和数据库状态。
- **修复方向**：vhost、pool、软链统一快照和补偿；预先校验 nginx 与 PHP-FPM；任何关键步骤失败均完整回滚。

### R6：站点删除在 nginx 校验失败时继续清理

- **优先级**：P1
- **状态**：代码路径已确认；运行中 nginx 的最终行为待验证。
- **证据**：[site.js](../agent/src/ops/site.js#L310-L359)、[handlers.js](../panel/src/services/handlers.js#L282-L296)。
- **风险**：旧 nginx 进程可能仍持有已删除站点配置，而文件、用户和数据库记录已清理；后续 reload/restart 才表现故障。
- **待验证内容**：校验失败后磁盘、运行中 nginx、PHP socket、站点文件和数据库是否一致。
- **建议验证方法**：在隔离 VM 中构造可控的全局 nginx 校验失败，再删除测试站点并检查各层状态。
- **修复方向**：删除操作遇到关键校验失败时中止并保留足够信息用于重试或恢复。

### R7：最低 Node 版本与真实发行版兼容性

- **优先级**：P1
- **状态**：待验证。
- **背景**：项目声明 Node.js `>=22.5.0`，本次测试环境为 Node.js 24.1.0；stub 测试未执行真实 apt、systemd、nginx 或 certbot。
- **风险**：最低 Node 版本的 `node:sqlite` 行为、发行版包名、PHP 版本、certbot 参数和 systemd 单元名可能与代码假设不同。
- **建议验证矩阵**：
  - Node.js 22.5、当前 Node.js 22 LTS、Node.js 24。
  - Debian 12、Ubuntu 22.04、Ubuntu 24.04。
  - nginx 安装、PHP 多版本、MariaDB、Redis、Node.js 安装与卸载。
  - ACME 测试环境签发/续期、手动证书上传、nginx/PHP reload。
- **修复方向**：建立可重复的 VM 集成测试，并将支持矩阵写入发布门禁。

### R8：大量命令输出和同步事件写入导致资源耗尽

- **优先级**：P2
- **状态**：无输出上限已确认；可接受阈值和实际性能待验证。
- **证据**：[exec.js](../agent/src/lib/exec.js#L41-L65)、[tasks.js](../panel/src/services/tasks.js#L42-L53)。
- **风险**：agent RSS 随命令输出增长；大量逐条同步 SQLite 写入阻塞 panel 事件循环，影响健康检查、登录和 SSE。
- **建议验证方法**：使用受控子进程分别产生 10 MB、100 MB 和更高输出，测量 RSS、事件循环延迟、SQLite 大小和 API P95/P99 延迟。
- **修复方向**：尾部环形缓冲、日志限流与背压、事件批量写入；为输出和单任务事件数设置明确预算。

### R9：登录节流和滑动会话的实际行为

- **优先级**：P2
- **状态**：待行为验证。
- **证据**：登录失败计数与清理逻辑位于 [auth.js](../panel/src/routes/auth.js#L31-L87)；服务端滑动续期位于 [sessions.js](../panel/src/services/sessions.js#L48-L55)，Cookie Max-Age 仅在登录时设置：[auth.js](../panel/src/routes/auth.js#L152-L157)。
- **风险**：失败计数不一定符合“连续失败”的直觉；服务端会话虽滑动续期，浏览器 Cookie 仍可能按原始 Max-Age 到期。
- **建议验证方法**：覆盖跨时段失败、锁定期结束、成功登录清零、持续活动超过原始 Cookie 有效期等场景，并检查禁用账号与不存在账号的响应差异。
- **修复方向**：明确固定窗口、滑动窗口或连续失败策略；明确会话采用滑动还是绝对过期，并使 Cookie 与服务端一致。

### R10：公网明文 HTTP 部署暴露登录凭据

- **优先级**：P2，若当前生产采用该模式则提升为 P1。
- **状态**：部署行为已确认；实际环境是否暴露待检查。
- **证据**：[install.sh](../deploy/install.sh#L379-L432)、[install.sh](../deploy/install.sh#L785-L789)。
- **风险**：无反代时默认监听 `0.0.0.0`，登录口令和 Cookie 通过明文 HTTP 传输。脚本已有警告，但无法防止用户忽略。
- **建议验证方法**：检查生产 `XFMP_BIND`、`XFMP_PUBLIC_URL`、TLS 终止位置、安全组和防火墙规则，并确认 Cookie 在 HTTPS 下带 `Secure`。
- **修复方向**：默认回环地址和 SSH 隧道；公网 HTTP 需显式确认；正常公网访问优先自动化 TLS 反代。

### R11：删除站点后的备份可追溯性

- **优先级**：P2
- **状态**：级联删除路径已确认；实际运维影响待验证。
- **风险**：删除前生成的备份文件可能仍存在，但对应数据库元数据随站点删除，降低备份盘点和恢复可追溯性。
- **建议验证方法**：执行带备份删除，比较备份目录、`backups` 表和保留期清理结果。
- **修复方向**：备份记录保存 slug、域名等快照；外键可改为可空 `site_id ON DELETE SET NULL`，避免元数据随站点消失。

### R12：前端动态 HTML 的完整 XSS 覆盖

- **优先级**：P2
- **状态**：待验证；本次未确认具体 XSS。
- **背景**：前端提供统一 `esc` 函数，抽查的日志和告警视图会转义动态内容，但项目中存在较多 `innerHTML` 和 `insertAdjacentHTML`。
- **建议验证方法**：系统检查所有动态插值点，使用站点名、备注、域名、日志和错误消息作为测试载荷，并进行浏览器端 DOM XSS 测试。
- **修复方向**：默认使用 `textContent` 和 DOM 构建；必须拼接 HTML 时采用统一、可审计的转义约束。

## 7. 改进优先级

### 第一阶段：敏感数据与 root 文件边界

1. 为任务列表和详情建立公开 DTO，移除原始 payload/result。
2. 清理历史秘密并轮换可能暴露的证书和 Redis 密码。
3. 对日志读取及其他 root 文件操作实施 no-follow、realpath 和文件类型校验。
4. 添加 viewer 权限与符号链接回归测试。

### 第二阶段：系统状态一致性

1. 备份未知或失败时禁止继续删除。
2. 配置应用和删除建立完整快照、校验、补偿与回滚。
3. 为 agent 操作引入持久化 operation ID、状态查询和幂等机制。
4. 面板重启后先对账，再更新最终任务状态。
5. 优雅退出明确处理运行中任务，避免直接关闭数据库后仍有任务写库。

### 第三阶段：测试与工程门禁

1. 使用 Node 内置测试运行器增加单元测试，继续保持零第三方依赖。
2. 增加真实 agent 的一次性 VM 集成测试和支持矩阵。
3. 在 PR、push 和 release 中执行语法、单元、冒烟和关键集成测试。
4. 将本报告中的高风险场景转化为固定回归用例。

### 第四阶段：运维与性能加固

1. 限制命令输出和任务事件体积，测量事件循环与 SQLite 延迟。
2. 收紧公网 HTTP 默认路径。
3. 明确登录节流和会话过期语义。
4. 保留删除站点的备份元数据，完善恢复演练。

## 8. 本次验证结果

| 验证项 | 结果 | 说明 |
| --- | --- | --- |
| JavaScript/MJS 语法检查 | 通过 | 所有 Git 跟踪的 JS/MJS 文件通过 `node --check` |
| 隔离端到端冒烟测试 | 46/46 通过 | 使用临时目录、独立端口和 stub agent，未写入项目数据目录 |
| 符号链接读取小实验 | 已复现 | `readTail` 可读取通过符号链接指向的目录外测试文件 |
| 工作区状态 | 分析过程未修改源码 | 本报告为唯一新增交付物 |
| 真实 root agent 集成 | 未执行 | 不对当前环境运行 apt、systemctl、nginx、certbot 或真实站点删除 |

另有一个文档一致性问题：[README.md](../README.md#L243-L250) 仍描述 35 项断言，而本次实际输出为 46 项，建议同步更新测试说明。

## 9. 结论

项目已经具备较完整的轻量 VPS 管理面板骨架，模块边界、零依赖策略、任务化设计和特权分离方向均较合理。下一阶段应优先把现有安全设计落实到每一个数据和文件操作细节，并建立面板状态与真实系统状态之间的可恢复一致性。

推荐的实施顺序是：

```text
敏感数据止血
  → root 文件边界加固
  → 配置与删除回滚
  → 超时/重启对账
  → 真实环境测试矩阵与 CI
  → 性能和运维体验优化
```

在完成 P0/P1 验证与修复前，不建议仅依据当前 stub 冒烟测试全部通过，就认定生产特权链路已经达到同等可靠程度。
