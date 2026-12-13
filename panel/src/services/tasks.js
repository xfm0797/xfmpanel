/**
 * 任务引擎：所有可能超过 2 秒的操作（装环境、建站、签证书）都异步化为任务。
 *
 * 设计要点：
 *  - 队列落在 SQLite，进程重启不丢任务；启动时把 running 状态的任务标记为
 *    failed（结果未知），避免“假运行”；
 *  - 同一目标同一类型不允许并发（避免两个任务同时改 nginx 配置）；
 *  - 每个任务的事件流既落库（可回看）又实时推给 SSE（可观察）。
 */

import { getDb, nowIso, parseJson, paging } from '../db/index.js';
import { uuid } from '../lib/crypto.js';
import { createLogger } from '../lib/logger.js';
import { TASK_LABELS, TASK_STATUS } from '../../../shared/protocol.js';
import { errors } from '../lib/errors.js';
import { handlers } from './handlers.js';
import { config } from '../config.js';
import { getSetting } from '../db/seed.js';
import { encryptSecret, decryptSecret } from '../lib/secret-store.js';
import { SECRET_KEYS, scrubSecrets } from '../lib/scrub.js';

const log = createLogger('tasks');

const listeners = new Map(); // taskId -> Set<fn>
const seqs = new Map(); // taskId -> last seq
const running = new Set();

// 长耗时任务类型的更宽容默认超时（毫秒）；其余走 config.taskTimeoutMs。
// 可被 settings 表的 task.timeout.<type>（毫秒）覆盖。
const TASK_TIMEOUT_OVERRIDES = {
  'site.backup': 120 * 60 * 1000,
  'cert.issue': 45 * 60 * 1000,
  'runtime.install': 60 * 60 * 1000,
};

function taskTimeoutMsFor(type) {
  const override = Number(getSetting(`task.timeout.${type}`, 0));
  if (Number.isFinite(override) && override > 0) return override;
  return TASK_TIMEOUT_OVERRIDES[type] ?? config.taskTimeoutMs;
}

// 仅在内存中暂存敏感字段：DB 保存脱敏 payload，执行时再合并回来。
// 面板重启后未执行的任务会丢失这部分内存状态，需由用户重新提交。
const taskSecrets = new Map(); // taskId -> { ...secrets }

/** 剥离 payload 顶层敏感字段，返回可落库的 clean 与内存态 secrets */
function extractSecrets(payload) {
  const obj = payload && typeof payload === 'object' ? payload : {};
  const secrets = {};
  const clean = {};
  for (const [k, v] of Object.entries(obj)) {
    if (SECRET_KEYS.has(k)) secrets[k] = v;
    else clean[k] = v;
  }
  return { clean, secrets };
}

function restoreSecrets(task) {
  const secrets = taskSecrets.get(task.id);
  if (secrets && task.payload && typeof task.payload === 'object') {
    task.payload = { ...task.payload, ...secrets };
  }
  return task;
}

function clearTaskSecrets(id) {
  taskSecrets.delete(id);
  getDb().run('DELETE FROM task_secrets WHERE task_id = ?', [id]);
}

/** 把秘密加密落盘，供面板重启后恢复排队任务 */
function persistTaskSecrets(id, secrets) {
  if (!secrets || !Object.keys(secrets).length) return;
  getDb().run(
    'INSERT OR REPLACE INTO task_secrets (task_id, data, created_at) VALUES (?, ?, ?)',
    [id, encryptSecret(JSON.stringify(secrets)), nowIso()],
  );
}

/** 启动时从加密存储恢复仍处于 queued 的任务秘密；无法解密或任务已消失的行直接丢弃 */
function loadTaskSecrets() {
  const db = getDb();
  const rows = db.all('SELECT task_id, data FROM task_secrets');
  for (const row of rows) {
    const task = db.get('SELECT id, status FROM tasks WHERE id = ?', [row.task_id]);
    if (!task || task.status !== 'queued') {
      db.run('DELETE FROM task_secrets WHERE task_id = ?', [row.task_id]);
      continue;
    }
    try {
      const secrets = JSON.parse(decryptSecret(row.data));
      if (secrets && typeof secrets === 'object') taskSecrets.set(row.task_id, secrets);
      else db.run('DELETE FROM task_secrets WHERE task_id = ?', [row.task_id]);
    } catch (err) {
      log.warn(`任务 ${row.task_id} 的加密秘密无法解密，已丢弃：${err.message}`);
      db.run('DELETE FROM task_secrets WHERE task_id = ?', [row.task_id]);
    }
  }
}

/** 清理已不在 DB 中的任务的内存秘密与加密落盘记录（防泄漏） */
function sweepTaskSecrets() {
  const db = getDb();
  for (const id of taskSecrets.keys()) {
    if (!db.get('SELECT id FROM tasks WHERE id = ?', [id])) taskSecrets.delete(id);
  }
  db.run('DELETE FROM task_secrets WHERE task_id NOT IN (SELECT id FROM tasks)');
}

export function onTaskEvent(taskId, fn) {
  if (!listeners.has(taskId)) listeners.set(taskId, new Set());
  listeners.get(taskId).add(fn);
  return () => {
    listeners.get(taskId)?.delete(fn);
    if (listeners.get(taskId)?.size === 0) listeners.delete(taskId);
  };
}

function nextSeq(taskId) {
  const cur = seqs.get(taskId) ?? 0;
  const next = cur + 1;
  seqs.set(taskId, next);
  return next;
}

function pushEvent(task, level, message) {
  const seq = nextSeq(task.id);
  const at = nowIso();
  const event = { taskId: task.id, seq, level, message, at };
  try {
    getDb().run(
      'INSERT INTO task_events (task_id, seq, level, message, at) VALUES (?, ?, ?, ?, ?)',
      [task.id, seq, level, String(message).slice(0, 4000), at],
    );
  } catch (err) {
    log.warn('任务事件落库失败', { message: err.message });
  }
  for (const fn of listeners.get(task.id) || []) {
    try { fn(event); } catch { /* ignore */ }
  }
  if (level === 'error') log.warn(`[${task.id}] ${message}`);
  return event;
}

export function getTask(id) {
  const row = getDb().get('SELECT * FROM tasks WHERE id = ?', [id]);
  return row ? mapTask(row) : null;
}

function mapTask(row) {
  return {
    id: row.id,
    type: row.type,
    typeLabel: TASK_LABELS[row.type] || row.type,
    targetType: row.target_type,
    targetId: row.target_id,
    title: row.title,
    status: row.status,
    priority: row.priority,
    progress: row.progress,
    // 对外 DTO 再做一次脱敏，防御历史数据或旁路写入带来的泄露
    payload: scrubSecrets(parseJson(row.payload, {})),
    result: scrubSecrets(parseJson(row.result, null)),
    error: row.error,
    createdBy: row.created_by,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    createdAt: row.created_at,
  };
}

export function listTasks(query = {}) {
  const db = getDb();
  const { page, size, offset } = paging(query, { defaultSize: 20 });
  const where = [];
  const params = [];
  if (query.status && TASK_STATUS.includes(query.status)) {
    where.push('status = ?');
    params.push(query.status);
  }
  if (query.type) { where.push('type = ?'); params.push(query.type); }
  if (query.targetType) { where.push('target_type = ?'); params.push(query.targetType); }
  if (query.targetId) { where.push('target_id = ?'); params.push(String(query.targetId)); }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = Number(db.get(`SELECT COUNT(*) c FROM tasks ${clause}`, params).c);
  const items = db
    .all(`SELECT * FROM tasks ${clause} ORDER BY created_at DESC LIMIT ? OFFSET ?`, [...params, size, offset])
    .map(mapTask);
  return { items, total, page, size };
}

export function getTaskEvents(taskId, { afterSeq = 0, limit = 500 } = {}) {
  return getDb()
    .all(
      'SELECT seq, level, message, at FROM task_events WHERE task_id = ? AND seq > ? ORDER BY seq LIMIT ?',
      [taskId, Number(afterSeq) || 0, Math.min(Number(limit) || 500, 2000)],
    );
}

export function findActiveTask({ type, targetType, targetId }) {
  const row = getDb().get(
    `SELECT * FROM tasks WHERE type = ? AND target_type = ? AND target_id = ?
     AND status IN ('queued','running') ORDER BY created_at DESC LIMIT 1`,
    [type, targetType, String(targetId)],
  );
  return row ? mapTask(row) : null;
}

export function createTask({
  type, title, targetType = null, targetId = null, payload = {}, createdBy = null, priority = 5,
}) {
  if (!handlers[type]) throw errors.validation(`未知任务类型：${type}`, 'type');

  if (targetType && targetId != null) {
    const active = findActiveTask({ type, targetType, targetId });
    if (active) {
      throw errors.taskConflict(`该对象已有进行中的任务（${active.typeLabel}），请等待完成`);
    }
    // 同一站点不允许并发任何变更类任务
    if (String(targetType) === 'site') {
      const any = getDb().get(
        `SELECT * FROM tasks WHERE target_type = 'site' AND target_id = ?
         AND status IN ('queued','running') LIMIT 1`,
        [String(targetId)],
      );
      if (any && any.type !== type) {
        throw errors.taskConflict(`站点尚有未完成任务（${TASK_LABELS[any.type] || any.type}），请等待完成`);
      }
    }
  }

  const id = uuid();
  const now = nowIso();
  // 敏感字段（证书私钥、服务密码等）不入 SQLite，仅在内存中随任务传递
  const { clean, secrets } = extractSecrets(payload);
  if (Object.keys(secrets).length) {
    taskSecrets.set(id, secrets);
    persistTaskSecrets(id, secrets);
  }
  getDb().run(
    `INSERT INTO tasks (id, type, target_type, target_id, title, status, priority, payload, created_by, created_at)
     VALUES (?, ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
    [id, type, targetType, targetId != null ? String(targetId) : null, title,
      priority, JSON.stringify(clean), createdBy, now],
  );
  return getTask(id);
}

export function cancelTask(id, actor) {
  const task = getTask(id);
  if (!task) throw errors.notFound('任务不存在');
  if (task.status !== 'queued') {
    // 运行中的任务往往正在执行 apt / certbot 等不可安全中断的特权操作，
    // 这里只允许取消尚未开始的任务，避免“面板显示已取消、agent 仍在改系统”。
    throw errors.conflict(
      task.status === 'running'
        ? '任务已开始执行，无法取消，请等待完成'
        : '任务已结束，无法取消',
    );
  }
  const db = getDb();
  db.tx(() => {
    const res = db.run(
      "UPDATE tasks SET status = 'canceled', finished_at = ?, error = ? WHERE id = ? AND status = 'queued'",
      [nowIso(), '用户取消', id],
    );
    if (Number(res.changes) !== 1) {
      throw errors.conflict('任务已开始执行，无法取消，请等待完成');
    }
    rollbackCanceledTask(task);
  });
  clearTaskSecrets(id);
  pushEvent(task, 'warn', `任务被 ${actor?.username || 'system'} 取消`);
  notifyFinished(id);
  return getTask(id);
}

/**
 * 手动重试失败/已取消的任务：以原 payload 重新入队一个新任务，原任务保留为
 * 失败历史。失败任务的秘密仍加密保留在 task_secrets（executeTask 失败路径不清除），
 * 重试时解密并迁移到新任务复用；无秘密时 secretsReused=false，前端需重传敏感参数
 * （如 cert.upload 重新选文件）。
 */
export function retryTask(id, actor) {
  const db = getDb();
  const row = db.get('SELECT * FROM tasks WHERE id = ?', [id]);
  if (!row) throw errors.notFound('任务不存在');
  if (!['failed', 'canceled'].includes(row.status)) {
    throw errors.conflict('仅失败或已取消的任务可以重试');
  }

  const cleanPayload = parseJson(row.payload, {});
  // 尝试解密原任务保留的秘密：失败任务保留，取消任务已被 cancelTask 清除
  let secrets = null;
  const secretRow = db.get('SELECT data FROM task_secrets WHERE task_id = ?', [id]);
  if (secretRow) {
    try {
      const parsed = JSON.parse(decryptSecret(secretRow.data));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) secrets = parsed;
    } catch (err) {
      log.warn(`任务 ${id} 重试时秘密解密失败，按无秘密重试：${err.message}`);
    }
  }
  const payload = secrets ? { ...cleanPayload, ...secrets } : { ...cleanPayload };

  // createTask 负责同目标并发冲突校验（已有进行中任务则抛 TASK_CONFLICT），
  // 并把秘密重新抽取、加密落盘到新任务 id 下。
  const newTask = createTask({
    type: row.type,
    title: row.title,
    targetType: row.target_type,
    targetId: row.target_id,
    payload,
    createdBy: actor?.id ?? row.created_by,
    priority: row.priority,
  });

  // 秘密已迁移到新任务，清除原任务的秘密行，避免失败任务长期滞留敏感数据
  if (secretRow) db.run('DELETE FROM task_secrets WHERE task_id = ?', [id]);

  const original = getTask(id);
  if (original) {
    pushEvent(original, 'info', `任务被 ${actor?.username || 'system'} 重试，新任务 ${newTask.id}`);
  }
  return { ...newTask, retriedFrom: id, secretsReused: Boolean(secrets) };
}

/** 取消排队任务后，把尚未被 agent 修改的对象恢复到一致状态 */
function rollbackCanceledTask(task) {
  const db = getDb();
  const now = nowIso();
  const payload = task.payload && typeof task.payload === 'object' ? task.payload : {};
  switch (task.type) {
    case 'site.create':
    case 'site.apply': {
      const siteId = payload.siteId ?? Number(task.targetId);
      db.run(
        "UPDATE sites SET status = 'error', last_error = ?, updated_at = ? WHERE id = ?",
        ['任务已取消，配置可能未生效，请重新应用', now, siteId],
      );
      break;
    }
    case 'site.remove': {
      const siteId = payload.siteId ?? Number(task.targetId);
      // 删除任务未执行，站点仍保持取消前的期望状态。
      db.run(
        `UPDATE sites SET status = CASE WHEN desired_state = 'stopped' THEN 'stopped' ELSE 'active' END,
           last_error = NULL, updated_at = ? WHERE id = ?`,
        [now, siteId],
      );
      break;
    }
    case 'runtime.install': {
      db.run(
        "UPDATE runtimes SET status = 'failed', last_error = ?, updated_at = ? WHERE kind = ? AND version = ?",
        ['安装已取消', now, payload.kind, payload.version],
      );
      break;
    }
    case 'runtime.remove': {
      db.run('UPDATE runtimes SET last_error = ?, updated_at = ? WHERE id = ?', [
        '卸载已取消', now, payload.runtimeId ?? Number(task.targetId),
      ]);
      break;
    }
    case 'cert.issue':
    case 'cert.upload': {
      db.run(
        "UPDATE certificates SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ?",
        ['任务已取消', now, payload.certId],
      );
      break;
    }
    default:
      break;
  }
}

function notifyFinished(taskId) {
  for (const fn of listeners.get(taskId) || []) {
    try { fn({ taskId, seq: -1, level: 'done', message: '任务结束', at: nowIso() }); } catch { /* ignore */ }
  }
  setTimeout(() => {
    listeners.delete(taskId);
    seqs.delete(taskId);
  }, 60_000).unref?.();
}

async function executeTask(task) {
  const controller = new AbortController();
  const ctx = {
    task,
    log: (level, msg) => pushEvent(task, level, msg),
    progress: (pct, msg) => {
      const value = Math.max(0, Math.min(100, Math.round(pct)));
      getDb().run('UPDATE tasks SET progress = ? WHERE id = ?', [value, task.id]);
      pushEvent(task, 'info', msg ? `[${value}%] ${msg}` : `进度 ${value}%`);
    },
    signal: controller.signal,
  };

  // 超时保护：handler 卡死会永久占用 running 槽。超时后 abort signal（经
  // agentHooks 传到 exec，由进程组 kill 终止子进程），并把任务标记失败。
  const timeoutMs = taskTimeoutMsFor(task.type);
  let timer = null;
  const timeoutP = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(Object.assign(
        new Error(`任务执行超时（${Math.round(timeoutMs / 1000)}s），已自动终止`),
        { code: 'TASK_TIMEOUT' },
      ));
    }, timeoutMs);
    timer.unref?.();
  });

  // handler 自身的 promise：超时后它可能因 abort 抛错，需吞掉避免 unhandledRejection；
  // 非超时场景的正常错误则向上抛出，交给外层 catch 落库。
  const handlerP = handlers[task.type](ctx).catch((err) => {
    if (controller.signal.aborted) {
      log.debug(`任务 ${task.id} handler 在取消后结束`, { message: err?.message });
      return undefined;
    }
    throw err;
  });

  let succeeded = false;
  try {
    pushEvent(task, 'info', `任务开始：${task.title}`);
    const result = await Promise.race([handlerP, timeoutP]);
    if (timer) { clearTimeout(timer); timer = null; }
    // 竞态：handler 晚到的结果不能覆盖超时已写入的 failed 状态
    if (controller.signal.aborted) return;
    getDb().run(
      'UPDATE tasks SET status = ?, progress = 100, result = ?, finished_at = ? WHERE id = ?',
      ['success', JSON.stringify(scrubSecrets(result ?? null)), nowIso(), task.id],
    );
    succeeded = true;
    pushEvent(task, 'success', '任务完成');
  } catch (err) {
    if (timer) { clearTimeout(timer); timer = null; }
    if (err && err.code === 'TASK_TIMEOUT') {
      controller.abort();
      log.warn(`任务 ${task.id} (${task.type}) 执行超时（${timeoutMs}ms），已标记失败并终止`);
    } else {
      log.error(`任务 ${task.id} (${task.type}) 失败`, { message: err?.message, stack: err?.stack });
    }
    getDb().run(
      'UPDATE tasks SET status = ?, error = ?, finished_at = ? WHERE id = ?',
      ['failed', String((err && err.message) || err).slice(0, 2000), nowIso(), task.id],
    );
    pushEvent(task, 'error', `任务失败：${(err && err.message) || err}`);
  } finally {
    if (timer) clearTimeout(timer);
    // 失败/超时保留加密落盘的秘密，供手动重试复用；仅成功后清除。
    if (succeeded) clearTaskSecrets(task.id);
    running.delete(task.id);
    notifyFinished(task.id);
  }
}

let timer = null;

function tick() {
  if (running.size >= config.taskConcurrency) return;
  const db = getDb();
  const slots = config.taskConcurrency - running.size;
  const rows = db.all(
    `SELECT * FROM tasks WHERE status = 'queued' ORDER BY priority ASC, created_at ASC LIMIT ?`,
    [slots],
  );
  for (const row of rows) {
    const claimed = db.run(
      `UPDATE tasks SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'`,
      [nowIso(), row.id],
    );
    if (Number(claimed.changes) !== 1) continue;
    running.add(row.id);
    const task = restoreSecrets(getTask(row.id));
    executeTask(task).catch((err) => log.error('任务执行器异常', { message: err.message }));
  }
}

export function startWorker() {
  if (timer) return;
  const db = getDb();

  // 进程重启：把“运行中”标记为失败（避免永远卡在 running）
  const stale = db.run(
    `UPDATE tasks SET status = 'failed', error = ?, finished_at = ?
     WHERE status = 'running'`,
    ['面板重启导致任务中断，请重试', nowIso()],
  );
  if (Number(stale.changes) > 0) {
    log.warn(`有 ${stale.changes} 个任务因面板重启被标记为失败`);
  }

  // 任务中断后，对象可能停留在中间态；没有待执行任务时统一迁到可重试状态。
  const staleRuntimes = db.run(
    `UPDATE runtimes SET status = 'failed', last_error = ?, updated_at = ?
     WHERE status = 'installing'
       AND NOT EXISTS (
         SELECT 1 FROM tasks
         WHERE tasks.status = 'queued' AND tasks.type = 'runtime.install'
           AND json_extract(tasks.payload, '$.kind') = runtimes.kind
           AND json_extract(tasks.payload, '$.version') = runtimes.version
       )`,
    ['面板重启导致安装中断，请重试', nowIso()],
  );
  const staleSites = db.run(
    `UPDATE sites SET status = 'error', last_error = ?, updated_at = ?
     WHERE status IN ('pending', 'deleting')
       AND NOT EXISTS (
         SELECT 1 FROM tasks
         WHERE tasks.status = 'queued' AND tasks.target_type = 'site'
           AND tasks.target_id = CAST(sites.id AS TEXT)
       )`,
    ['面板重启导致操作中断，请重试', nowIso()],
  );
  if (Number(staleRuntimes.changes) > 0) {
    log.warn(`有 ${staleRuntimes.changes} 个运行时因面板重启被标记为失败`);
  }
  if (Number(staleSites.changes) > 0) {
    log.warn(`有 ${staleSites.changes} 个站点因面板重启被标记为异常`);
  }

  // 恢复加密落盘的任务秘密：排队中的 cert.upload 等任务重启后仍可执行
  loadTaskSecrets();

  timer = setInterval(() => {
    try { tick(); } catch (err) { log.error('任务调度异常', { message: err.message }); }
  }, config.taskPollMs);
  timer.unref?.();
  tick();
  log.info(`任务引擎已启动（并发 ${config.taskConcurrency}）`);
}

export function stopWorker() {
  if (timer) clearInterval(timer);
  timer = null;
}

/** 清理历史任务与事件，避免 SQLite 无限膨胀 */
export function cleanupOldTasks() {
  const settingDays = Number(getSetting('ops.taskRetentionDays', config.taskRetentionDays));
  const days = Number.isFinite(settingDays) && settingDays > 0 ? settingDays : config.taskRetentionDays;
  const cutoff = new Date(Date.now() - days * 86400 * 1000).toISOString();
  const db = getDb();
  const res = db.run(
    "DELETE FROM tasks WHERE created_at < ? AND status IN ('success','failed','canceled')",
    [cutoff],
  );
  // 同步清理失去宿主任务的孤立事件，避免 task_events 无限增长
  db.run('DELETE FROM task_events WHERE task_id NOT IN (SELECT id FROM tasks)');
  sweepTaskSecrets();
  return res.changes;
}

export function taskStats() {
  const db = getDb();
  const rows = db.all('SELECT status, COUNT(*) c FROM tasks GROUP BY status');
  const out = { queued: 0, running: 0, success: 0, failed: 0, canceled: 0 };
  for (const r of rows) out[r.status] = Number(r.c);
  const oldest = db.get("SELECT MIN(created_at) AS t FROM tasks WHERE status = 'queued'");
  out.oldestQueuedSec = oldest?.t
    ? Math.max(0, Math.round((Date.now() - new Date(oldest.t).getTime()) / 1000))
    : 0;
  return out;
}

/** 队列是否达到降级阈值：排队数过多，或最老排队任务等待过久 */
export function taskQueueDegraded(stats) {
  return (
    Number(stats?.queued) >= config.taskQueueDegradedQueued ||
    Number(stats?.oldestQueuedSec) >= config.taskQueueDegradedAgeSec
  );
}

/** 健康检查用的任务队列快照：指标 + 是否降级（不直接抛 500，避免误伤探活） */
export function taskHealth() {
  const stats = taskStats();
  const degraded = taskQueueDegraded(stats);
  return {
    queued: stats.queued,
    running: stats.running,
    oldestQueuedSec: stats.oldestQueuedSec,
    degraded,
    degradedReason: degraded
      ? `队列积压：queued=${stats.queued}（阈值 ${config.taskQueueDegradedQueued}），最老等待 ${stats.oldestQueuedSec}s（阈值 ${config.taskQueueDegradedAgeSec}s）`
      : '',
  };
}

export { pushEvent };
