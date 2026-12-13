/**
 * 认证接口：登录 / 登出 / 当前身份 / 改密。
 *
 * 防暴力破解采取三层：
 *   1) 全局 IP 限流（security.rateLimit）
 *   2) login_throttle 表：按 IP 与“IP+用户名”计数，超阈值锁定 15 分钟
 *   3) 连续失败渐进延迟；用户维度只记 failed_attempts 供审计，不做账号硬锁
 */

import { getDb, nowIso } from '../db/index.js';
import { createSession, revokeSession, SESSION_COOKIE } from '../services/sessions.js';
import { getUserByUsername, getUserById, permissionsOf, changeOwnPassword } from '../services/users.js';
import { record } from '../services/audit.js';
import { verifyPassword, hashPassword } from '../lib/crypto.js';
import { errors, HttpError } from '../lib/errors.js';
import { requireLogin } from '../http/security.js';
import { config, isHttpsRequest } from '../config.js';
import { getSetting, getSettings } from '../db/seed.js';
import { AUDIT_ACTIONS } from '../../../shared/protocol.js';
import { assertString } from '../../../shared/validate.js';
import { createLogger } from '../lib/logger.js';

const log = createLogger('auth');

// 固定假哈希：用户不存在时也执行一次密码校验，消除账号枚举的时序侧信道
const DUMMY_HASH = hashPassword(`dummy-timing-${Math.random().toString(36).slice(2)}`);

function throttleKeys(ip, username) {
  // 只按“IP”和“IP+用户名”计数：不再按用户名全局计数，
  // 避免攻击者用少量错误密码把管理员账号硬锁 15 分钟（拒绝服务）。
  return [`ip:${ip}`, `pair:${username}@${ip}`];
}

async function checkThrottle(keys) {
  const db = getDb();
  const now = Date.now();
  let maxCount = 0;
  for (const key of keys) {
    const row = db.get('SELECT * FROM login_throttle WHERE key = ?', [key]);
    if (!row) continue;
    if (row.blocked_until && new Date(row.blocked_until).getTime() > now) {
      const mins = Math.ceil((new Date(row.blocked_until).getTime() - now) / 60000);
      throw new HttpError('ACCOUNT_LOCKED', {
        message: `尝试次数过多，请 ${mins} 分钟后再试`,
      });
    }
    // 滑动窗口：超过锁定窗口无新失败则重置，避免历史失败永久累计
    if (now - new Date(row.first_at).getTime() > config.loginLockMinutes * 60000) {
      db.run('DELETE FROM login_throttle WHERE key = ?', [key]);
      continue;
    }
    maxCount = Math.max(maxCount, Number(row.count) || 0);
  }
  // 渐进延迟：连续失败时逐步放慢响应，显著提高暴力破解成本且不会锁死账号。
  if (maxCount >= 3) {
    const delay = Math.min((maxCount - 2) * 250, 1500);
    await new Promise((resolve) => setTimeout(resolve, delay));
  }
}

function bumpThrottle(keys) {
  const db = getDb();
  const now = new Date();
  const configured = Number(getSetting('security.loginMaxAttempts', config.loginMaxAttempts));
  const maxAttempts = Number.isFinite(configured) && configured >= 1 ? configured : config.loginMaxAttempts;
  for (const key of keys) {
    const row = db.get('SELECT * FROM login_throttle WHERE key = ?', [key]);
    if (!row) {
      db.run('INSERT INTO login_throttle (key, count, first_at) VALUES (?, 1, ?)', [key, now.toISOString()]);
      continue;
    }
    const count = Number(row.count) + 1;
    const blocked = count >= maxAttempts
      ? new Date(Date.now() + config.loginLockMinutes * 60000).toISOString()
      : null;
    db.run('UPDATE login_throttle SET count = ?, first_at = ?, blocked_until = ? WHERE key = ?', [count, now.toISOString(), blocked, key]);
  }
}

function clearThrottle(keys) {
  const db = getDb();
  for (const key of keys) db.run('DELETE FROM login_throttle WHERE key = ?', [key]);
}

/** 清理已解锁且长期无活动的限流记录，避免 login_throttle 无限增长 */
export function cleanupLoginThrottle() {
  const now = Date.now();
  const res = getDb().run(
    `DELETE FROM login_throttle
      WHERE (blocked_until IS NOT NULL AND blocked_until < ?)
         OR (blocked_until IS NULL AND first_at < ?)`,
    [new Date(now).toISOString(), new Date(now - 24 * 3600 * 1000).toISOString()],
  );
  return res.changes;
}

function publicUser(user) {
  return {
    id: user.id,
    username: user.username,
    displayName: user.displayName,
    role: user.role,
    status: user.status,
    permissions: permissionsOf(user.role),
    lastLoginAt: user.lastLoginAt,
  };
}

export function registerAuthRoutes(app) {
  app.post('/api/v1/auth/login', async (ctx) => {
    const username = assertString(ctx.body?.username, { field: 'username', min: 1, max: 64 });
    const password = assertString(ctx.body?.password, { field: 'password', min: 1, max: 128, trim: false });

    const keys = throttleKeys(ctx.ip, username);
    await checkThrottle(keys);

    const user = getUserByUsername(username);
    // 无论用户是否存在/是否禁用，都执行一次密码校验：
    // 不存在时用固定假哈希，消除账号枚举的时序与响应码差异。
    const passwordOk = user
      ? verifyPassword(password, user.password_hash)
      : verifyPassword(password, DUMMY_HASH);

    if (!user || !passwordOk || user.status !== 'active') {
      const reason = !user ? 'user_not_found' : (!passwordOk ? 'bad_password' : 'disabled');
      // 审计区分原因（管理员可见），但对外统一返回 401
      if (user && !passwordOk) {
        // 只记录失败次数用于审计，不再按账号硬锁：硬锁会被用来锁死管理员。
        const attempts = Number(user.failed_attempts) + 1;
        getDb().run('UPDATE users SET failed_attempts = ? WHERE id = ?', [attempts, user.id]);
      }
      bumpThrottle(keys);
      record({
        actor: { id: user?.id, username },
        action: AUDIT_ACTIONS.LOGIN_FAILED,
        resource: 'auth',
        result: 'failed',
        detail: { reason },
        ip: ctx.ip,
        ua: ctx.ua,
      });
      throw new HttpError('AUTH_FAILED', { message: '用户名或密码错误' });
    }

    clearThrottle(keys);
    getDb().run(
      'UPDATE users SET failed_attempts = 0, locked_until = NULL, last_login_at = ?, last_login_ip = ? WHERE id = ?',
      [nowIso(), ctx.ip, user.id],
    );

    const session = createSession(user.id, { ip: ctx.ip, ua: ctx.ua });
    ctx.setCookie(SESSION_COOKIE, session.token, {
      // 以会话实际过期时间为准，跟随 security.sessionTtlHours 设置
      maxAge: Math.max(60, Math.floor((new Date(session.expiresAt).getTime() - Date.now()) / 1000)),
      secure: isHttpsRequest(ctx.req),
    });

    record({
      actor: { id: user.id, username: user.username },
      action: AUDIT_ACTIONS.LOGIN,
      resource: 'auth',
      ip: ctx.ip,
      ua: ctx.ua,
      detail: { sessionExpiresAt: session.expiresAt },
    });
    log.info(`${username} 登录成功`, { ip: ctx.ip });

    return ctx.json({
      ok: true,
      data: {
        user: publicUser(getUserById(user.id)),
        csrfToken: session.csrf,
        expiresAt: session.expiresAt,
      },
    });
  });

  app.get('/api/v1/auth/me', requireLogin(), async (ctx) => {
    return {
      user: publicUser(ctx.user),
      csrfToken: ctx.session.csrf_token,
      settings: sanitizeSettings(getSettings('panel.')),
    };
  });

  app.post('/api/v1/auth/logout', requireLogin(), async (ctx) => {
    const token = ctx.cookies[SESSION_COOKIE];
    revokeSession(token);
    ctx.clearCookie(SESSION_COOKIE);
    ctx.audit(AUDIT_ACTIONS.LOGOUT, { resource: 'auth' });
    return { ok: true };
  });

  app.post('/api/v1/auth/password', requireLogin(), async (ctx) => {
    const oldPassword = assertString(ctx.body?.oldPassword, { field: 'oldPassword', min: 1, max: 128, trim: false });
    const newPassword = assertString(ctx.body?.newPassword, { field: 'newPassword', min: 10, max: 128, trim: false });
    changeOwnPassword(ctx.user.id, oldPassword, newPassword, ctx.session.id);
    ctx.audit(AUDIT_ACTIONS.PASSWORD_CHANGE, { resource: 'user', resourceId: ctx.user.id });
    // 其它会话已被踢下线，当前会话保留
    return { ok: true };
  });
}

function sanitizeSettings(all) {
  return Object.fromEntries(Object.entries(all).filter(([k]) => !/secret|key|password/i.test(k)));
}
