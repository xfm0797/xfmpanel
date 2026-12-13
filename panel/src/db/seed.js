/**
 * 首次启动初始化：默认设置 + 超管账号。
 *
 * 超管密码来源优先级：
 *   1) XFMP_ADMIN_PASSWORD 环境变量（推荐在安装脚本里生成随机密码）
 *   2) 随机生成，写入 <dataDir>/initial-admin.txt（0600），并在控制台提示
 */

import fs from 'node:fs';
import path from 'node:path';
import { getDb, nowIso } from './index.js';
import { config } from '../config.js';
import { hashPassword, randomToken } from '../lib/crypto.js';
import { createLogger } from '../lib/logger.js';
import { encryptSecret, decryptSecret } from '../lib/secret-store.js';

const log = createLogger('seed');

const DEFAULT_SETTINGS = {
  'panel.name': 'XFMPanel',
  'panel.publicUrl': '',
  'site.defaultAppType': 'php',
  'site.defaultPhpVersion': '8.3',
  'site.defaultRewrite': 'none',
  'cert.email': '',
  'cert.autoRenew': 'true',
  'cert.renewBeforeDays': '30',
  'security.sessionTtlHours': '12',
  'security.loginMaxAttempts': '5',
  'ops.taskRetentionDays': '30',
  'ops.backupRetentionDays': '30',
  'ops.backupBeforeDelete': 'true',
  'notify.webhookUrl': '',
};

export function seedDatabase() {
  const db = getDb();
  const now = nowIso();

  const insertSetting = db.db.prepare(
    `INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(key) DO NOTHING`,
  );
  for (const [k, v] of Object.entries(DEFAULT_SETTINGS)) {
    insertSetting.run(k, v, now);
  }

  const count = Number(db.get('SELECT COUNT(*) c FROM users').c);
  if (count > 0) return { created: false };

  const username = process.env.XFMP_ADMIN_USER || 'admin';
  let password = config.bootstrapAdminPassword;
  let generated = false;
  if (!password) {
    password = `${randomToken(9)}Aa1!`;
    generated = true;
  }

  db.run(
    `INSERT INTO users (username, display_name, password_hash, role, status, password_changed_at, created_at, updated_at)
     VALUES (?, ?, ?, 'owner', 'active', ?, ?, ?)`,
    [username, '超级管理员', hashPassword(password), now, now, now],
  );

  if (generated) {
    fs.mkdirSync(config.dataDir, { recursive: true });
    const file = path.join(config.dataDir, 'initial-admin.txt');
    fs.writeFileSync(
      file,
      `XFMPanel 初始账号\n用户名: ${username}\n密码: ${password}\n生成时间: ${now}\n首次登录后请立即修改密码，并删除本文件。\n`,
      { mode: 0o600 },
    );
    log.warn(`已生成初始管理员账号，密码见 ${file}`);
  }

  log.info(`初始化完成，管理员账号：${username}`);
  return { created: true, username, generated };
}

const ENC_PREFIX = 'enc:v1:';
// 命中则 setSetting 加密落盘、getSetting 解密读出。基于「末尾敏感后缀」匹配，
// 覆盖 smtp.password / notify.webhookSecret / integrations.githubApiKey / alert.token 等；
// 现有默认 key（见 DEFAULT_SETTINGS）均不命中，行为零变更。
const SENSITIVE_SUFFIXES = ['password', 'passwd', 'pwd', 'secret', 'token', 'apikey'];

export function isSensitiveSettingKey(key) {
  const k = String(key).toLowerCase();
  return SENSITIVE_SUFFIXES.some((s) => k.endsWith(s));
}

/** 读出时按值前缀解密：仅命中 enc: 前缀才解密；解密失败返回 fallback，不崩溃。
 *  用「值前缀」而非「key 匹配」判定解密，可避免旧明文行被误解密、也避免重复解密。 */
function decryptStored(value, fallback) {
  if (typeof value !== 'string' || !value.startsWith(ENC_PREFIX)) return value;
  try {
    return decryptSecret(value.slice(ENC_PREFIX.length));
  } catch (e) {
    log.warn('setting 密文解密失败，返回兜底值', { error: String(e && e.message) });
    return fallback;
  }
}

export function getSetting(key, fallback = null) {
  const row = getDb().get('SELECT value FROM settings WHERE key = ?', [key]);
  return row ? decryptStored(row.value, fallback) : fallback;
}

export function getSettings(prefix = '') {
  const rows = getDb().all(
    prefix ? 'SELECT key, value FROM settings WHERE key LIKE ? ORDER BY key' : 'SELECT key, value FROM settings ORDER BY key',
    prefix ? [`${prefix}%`] : [],
  );
  return Object.fromEntries(rows.map((r) => [r.key, decryptStored(r.value, null)]));
}

export function setSetting(key, value, userId = null) {
  const str = String(value);
  const stored = isSensitiveSettingKey(key) && str !== '' ? ENC_PREFIX + encryptSecret(str) : str;
  getDb().run(
    `INSERT INTO settings (key, value, updated_at, updated_by) VALUES (?, ?, ?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at, updated_by = excluded.updated_by`,
    [key, stored, nowIso(), userId],
  );
}
