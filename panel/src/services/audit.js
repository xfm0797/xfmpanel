/**
 * 审计日志：所有写操作都必须留痕（谁、从哪个 IP、对哪个资源做了什么、结果如何）。
 */

import { getDb, nowIso, parseJson } from '../db/index.js';
import { getSetting } from '../db/seed.js';
import { config } from '../config.js';
import { createLogger } from '../lib/logger.js';

const log = createLogger('audit');

export function record({ actor, action, resource, resourceId, detail, result = 'success', ip, ua }) {
  try {
    getDb().run(
      `INSERT INTO audit_logs (actor_id, actor_name, action, resource, resource_id, result, ip, user_agent, detail, at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        actor?.id ?? null,
        actor?.username || 'system',
        action,
        resource ?? null,
        resourceId != null ? String(resourceId) : null,
        result,
        ip ?? null,
        ua ? String(ua).slice(0, 300) : null,
        JSON.stringify(detail ?? {}),
        nowIso(),
      ],
    );
  } catch (err) {
    // 审计写入失败不能阻塞业务，但必须留下痕迹
    log.error('审计日志写入失败', { message: err.message, action });
  }
}

/** 按保留期清理审计日志，避免 SQLite 无限膨胀。保留期可被 settings 表的 ops.auditRetentionDays 覆盖。 */
export function cleanupAuditLogs() {
  const settingDays = Number(getSetting('ops.auditRetentionDays', config.auditRetentionDays));
  const days = Number.isFinite(settingDays) && settingDays > 0 ? settingDays : config.auditRetentionDays;
  const cutoff = new Date(Date.now() - days * 86400 * 1000).toISOString();
  return getDb().run('DELETE FROM audit_logs WHERE at < ?', [cutoff]).changes;
}

const EXPORT_FIELDS = ['at', 'action', 'actorName', 'actorId', 'resource', 'resourceId', 'result', 'ip', 'userAgent', 'detail'];

function csvField(v) {
  const s = v == null ? '' : String(v);
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/**
 * 流式导出审计日志（CSV 默认 / JSONL），逐行写 res，不缓冲全量。
 * 支持过滤：action（前缀匹配）、actor（actor_name 精确）、result、from/to（at 范围）。
 */
export function streamAuditExport(res, query = {}) {
  const format = query.format === 'jsonl' ? 'jsonl' : 'csv';
  const where = [];
  const params = [];
  if (query.action) { where.push('action LIKE ?'); params.push(`${query.action}%`); }
  if (query.actor) { where.push('actor_name = ?'); params.push(String(query.actor)); }
  if (query.result) { where.push('result = ?'); params.push(String(query.result)); }
  if (query.from) { where.push('at >= ?'); params.push(String(query.from)); }
  if (query.to) { where.push('at <= ?'); params.push(String(query.to)); }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const stmt = getDb().db.prepare(
    `SELECT at, action, actor_name AS actorName, actor_id AS actorId,
            resource, resource_id AS resourceId, result, ip, user_agent AS userAgent, detail
     FROM audit_logs ${clause} ORDER BY id ASC`,
  );

  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
  res.writeHead(200, {
    'Content-Type': format === 'jsonl' ? 'application/x-ndjson; charset=utf-8' : 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="audit-logs-${stamp}.${format === 'jsonl' ? 'jsonl' : 'csv'}"`,
    'Cache-Control': 'no-store',
  });

  let wroteHeader = false;
  for (const row of stmt.iterate(...params)) {
    if (format === 'jsonl') {
      res.write(`${JSON.stringify({
        at: row.at, action: row.action, actorName: row.actorName, actorId: row.actorId,
        resource: row.resource, resourceId: row.resourceId, result: row.result,
        ip: row.ip, userAgent: row.userAgent, detail: parseJson(row.detail, {}),
      })}\n`);
    } else {
      if (!wroteHeader) { res.write(`${EXPORT_FIELDS.join(',')}\n`); wroteHeader = true; }
      res.write(`${[row.at, row.action, row.actorName, row.actorId, row.resource,
        row.resourceId, row.result, row.ip, row.userAgent, row.detail].map(csvField).join(',')}\n`);
    }
  }
  if (format === 'csv' && !wroteHeader) res.write(`${EXPORT_FIELDS.join(',')}\n`);
  res.end();
}

/** 供路由层便捷调用：ctx.audit('site.create', {...}) */
export function flushContextAudit(ctx) {
  const a = ctx.locals?.audit;
  if (!a) return;
  let detail = a.detail;
  if (typeof detail === 'function') {
    try { detail = detail(); } catch { detail = undefined; }
  }
  record({
    actor: ctx.user,
    action: a.action,
    resource: a.resource,
    resourceId: a.resourceId,
    result: a.result,
    detail,
    ip: ctx.ip,
    ua: ctx.ua,
  });
  ctx.locals.audit = null;
}
