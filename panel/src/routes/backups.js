/**
 * 备份接口：列表查询 + 文件下载。备份归属站点，故沿用 site:read 权限。
 */

import fs from 'node:fs';
import path from 'node:path';
import { perm } from '../http/security.js';
import { listBackups, getBackup } from '../services/backups.js';
import { errors } from '../lib/errors.js';
import { createLogger } from '../lib/logger.js';

const log = createLogger('routes.backups');

export function registerBackupRoutes(app) {
  app.get('/api/v1/backups', perm('site:read'), async (ctx) => listBackups(ctx.query));

  app.get('/api/v1/backups/:id/download', perm('site:read'), async (ctx) => {
    const backup = getBackup(ctx.params.id);
    if (!backup) throw errors.notFound('备份不存在');
    // 下载前 stat 校验：文件已被外部清理时返回 404，而不是返回空响应
    let stat;
    try { stat = fs.statSync(backup.path); } catch { throw errors.notFound('备份文件不存在'); }
    if (!stat.isFile()) throw errors.notFound('备份文件不存在');

    const filename = path.basename(backup.path);
    ctx.res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Content-Length': String(stat.size),
    });
    const stream = fs.createReadStream(backup.path);
    stream.on('error', (err) => {
      log.error(`备份下载流失败 ${backup.id}`, { message: err.message });
      if (!ctx.res.headersSent) ctx.res.writeHead(404);
      ctx.res.end();
    });
    stream.pipe(ctx.res);
    // 已直接写响应：框架检测到 res.headersSent 后会跳过默认 204
    return undefined;
  });
}
