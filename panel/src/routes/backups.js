/**
 * 备份接口：列表查询。备份归属站点，故沿用 site:read 权限。
 */

import { perm } from '../http/security.js';
import { listBackups } from '../services/backups.js';

export function registerBackupRoutes(app) {
  app.get('/api/v1/backups', perm('site:read'), async (ctx) => listBackups(ctx.query));
}
