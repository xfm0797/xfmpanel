/**
 * 备份保留策略：按 ops.backupRetentionDays 清理 agent 磁盘文件与 backups 记录。
 */

import fs from 'node:fs';
import path from 'node:path';
import { getDb, parseJson, paging } from '../db/index.js';
import { getSetting } from '../db/seed.js';
import { config } from '../config.js';
import { createLogger } from '../lib/logger.js';
import { callAgent } from './agent.js';

const log = createLogger('backups');

/**
 * 备份列表：站点删除后 site_id 被置空，但 slug/name/domains 快照仍保留，
 * 因此备份记录不会随站点消失而变成孤儿数据。
 */
export function listBackups(query = {}) {
  const db = getDb();
  const { page, size, offset } = paging(query, { defaultSize: 20 });
  const where = [];
  const params = [];
  if (query.siteId) { where.push('site_id = ?'); params.push(Number(query.siteId)); }
  const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = Number(db.get(`SELECT COUNT(*) c FROM backups ${clause}`, params).c);
  const rows = db.all(
    `SELECT id, site_id, site_slug, site_name, site_domains, path, size_bytes, status, created_at
     FROM backups ${clause} ORDER BY id DESC LIMIT ? OFFSET ?`,
    [...params, size, offset],
  );
  const items = rows.map(mapBackup);
  return { items, total, page, size };
}

function mapBackup(r) {
  return {
    id: r.id,
    siteId: r.site_id,
    siteSlug: r.site_slug,
    siteName: r.site_name,
    siteDomains: parseJson(r.site_domains, []),
    path: r.path,
    sizeBytes: r.size_bytes,
    status: r.status,
    // 文件存在性：磁盘可能被外部清理（如过期回收），仅标记不报错
    fileExists: Boolean(r.path) && fs.existsSync(r.path),
    createdAt: r.created_at,
  };
}

/** 按 id 取单条备份（含 fileExists 标记），不存在返回 null */
export function getBackup(id) {
  const row = getDb().get(
    `SELECT id, site_id, site_slug, site_name, site_domains, path, size_bytes, status, created_at
     FROM backups WHERE id = ?`,
    [Number(id)],
  );
  return row ? mapBackup(row) : null;
}

export async function cleanupOldBackups() {
  const configured = Number(getSetting('ops.backupRetentionDays', config.backupRetentionDays));
  const keepDays = Number.isFinite(configured) && configured > 0 ? configured : config.backupRetentionDays;

  const res = await callAgent('site.backup.prune', { keepDays }, { timeoutMs: 60_000 });
  const deleted = Array.isArray(res?.deleted) ? res.deleted : [];
  if (!deleted.length) return { deleted: 0, freedBytes: 0 };

  const db = getDb();
  for (const file of deleted) db.run('DELETE FROM backups WHERE path = ?', [file]);

  const freedBytes = Number(res.freedBytes) || 0;
  log.info(`清理过期备份 ${deleted.length} 个，释放 ${(freedBytes / 1048576).toFixed(1)}MB`);
  return { deleted: deleted.length, freedBytes };
}
