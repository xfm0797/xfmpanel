#!/usr/bin/env node
/** 安全与可靠性回归：仅使用临时目录、stub agent 和本地子进程。 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xfmp-regression-'));
const ADMIN_PASSWORD = 'RegressionAdmin123!';

process.env.XFMP_ENV = 'dev';
process.env.XFMP_DATA_DIR = tmp;
process.env.XFMP_DB = path.join(tmp, 'panel.db');
process.env.XFMP_LOG_DIR = path.join(tmp, 'logs');
process.env.XFMP_AGENT_MODE = 'stub';
process.env.XFMP_ADMIN_PASSWORD = ADMIN_PASSWORD;
process.env.XFMP_BIND = '127.0.0.1';
process.env.XFMP_PORT = '0';
process.env.XFMP_TRUST_PROXY = '1';
process.env.XFMP_TASK_POLL_MS = '10';

const { ensureDir, readTail, writeAtomic } = await import('../agent/src/lib/fs-safe.js');
const { run, withExecSignal } = await import('../agent/src/lib/exec.js');
const { migrate } = await import('../panel/src/db/migrate.js');
const { openDatabase, nowIso } = await import('../panel/src/db/index.js');
const { seedDatabase } = await import('../panel/src/db/seed.js');
const { createApp, startServer } = await import('../panel/src/lib/http.js');
const { middlewares } = await import('../panel/src/http/security.js');
const { registerRoutes } = await import('../panel/src/routes/index.js');
const { handlers } = await import('../panel/src/services/handlers.js');
const { createTask, getTask, listTasks, startWorker, stopWorker } = await import('../panel/src/services/tasks.js');
const { createSite, deleteSite } = await import('../panel/src/services/sites.js');
const { uploadCertificate } = await import('../panel/src/services/certs.js');
const { createUser, updateUser, getUserByUsername } = await import('../panel/src/services/users.js');
const { sha256 } = await import('../panel/src/lib/crypto.js');

let passed = 0;
let failed = 0;
function ok(name, condition, detail = '') {
  if (condition) {
    passed += 1;
    console.log(`  ✓ ${name}`);
  } else {
    failed += 1;
    console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitTask(id) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const task = getTask(id);
    if (task && !['queued', 'running'].includes(task.status)) return task;
    await sleep(20);
  }
  throw new Error(`任务 ${id} 等待超时`);
}

async function testFsSafe() {
  console.log('\n[1] 文件系统 no-follow');
  const base = path.join(tmp, 'fs-base');
  const outside = path.join(tmp, 'fs-outside');
  fs.mkdirSync(base, { recursive: true });
  fs.mkdirSync(outside, { recursive: true, mode: 0o755 });
  fs.writeFileSync(path.join(outside, 'secret.log'), 'outside-canary\nsecond line\n');
  fs.chmodSync(outside, 0o755);

  fs.symlinkSync(path.join(outside, 'secret.log'), path.join(base, 'access.log'));
  assert.throws(() => readTail(path.join(base, 'access.log')), /符号链接/);
  ok('最终日志文件符号链接被拒绝', true);

  fs.symlinkSync(outside, path.join(base, 'linked'));
  assert.throws(() => readTail(path.join(base, 'linked', 'secret.log')), /符号链接/);
  ok('父目录符号链接读取被拒绝', true);

  fs.symlinkSync(outside, path.join(base, 'public'));
  assert.throws(() => ensureDir(path.join(base, 'public'), { mode: 0o700 }), /符号链接/);
  assert.throws(() => writeAtomic(path.join(base, 'public', 'index.html'), 'bad'), /符号链接/);
  ok('符号链接目录不会被 chmod', (fs.statSync(outside).mode & 0o777) === 0o755);
  ok('符号链接目录外不会写入文件', !fs.existsSync(path.join(outside, 'index.html')));

  const normal = path.join(base, 'normal');
  await ensureDir(normal, { mode: 0o750 });
  writeAtomic(path.join(normal, 'access.log'), 'normal line\n');
  assert.deepEqual(readTail(path.join(normal, 'access.log')), ['normal line']);
  ok('普通目录写入和日志读取仍可用', true);
}

async function testExec() {
  console.log('\n[2] 命令输出与进程组');
  const lines = [];
  const output = await run(process.execPath, ['-e', "process.stdout.write('x'.repeat(2 * 1024 * 1024) + '\\nTAIL\\n')"], {
    onLine: (line) => lines.push(line),
  });
  ok('stdout 保留上限为 1 MiB', output.stdout.length === 1024 * 1024, `实际 ${output.stdout.length}`);
  ok('stdout 保留末尾内容', output.stdout.endsWith('TAIL\n'));
  ok('长行 onLine 缓冲有上限', lines.length > 1 && lines.every((line) => line.length <= 64 * 1024 + 1));

  const marker = path.join(tmp, 'descendant-ran');
  const pidFile = path.join(tmp, 'descendant.pid');
  const childSource = `setTimeout(() => require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran'), 600); setTimeout(() => {}, 5000);`;
  const parentSource = `
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    const child = spawn(process.execPath, ['-e', ${JSON.stringify(childSource)}], { stdio: 'ignore' });
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
    setTimeout(() => {}, 5000);
  `;
  let descendantPid = null;
  try {
    await assert.rejects(
      run(process.execPath, ['-e', parentSource], { timeout: 200 }),
      (err) => err.code === 'EXEC_TIMEOUT',
    );
    await sleep(800);
    ok('超时返回 EXEC_TIMEOUT', true);
    ok('超时终止整个进程组', !fs.existsSync(marker));
    if (fs.existsSync(pidFile)) {
      descendantPid = Number(fs.readFileSync(pidFile, 'utf8'));
      let alive = true;
      try { process.kill(descendantPid, 0); } catch { alive = false; }
      ok('子孙进程不再存活', !alive);
    } else {
      ok('子孙进程 PID 已采集', false);
    }
  } finally {
    if (descendantPid) {
      try { process.kill(descendantPid, 'SIGKILL'); } catch { /* 已退出 */ }
    }
  }

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  await assert.rejects(
    withExecSignal(controller.signal, () => run(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'])),
    (err) => err.code === 'EXEC_ABORTED',
  );
  ok('断连使用的 AbortSignal 可取消命令', true);
}

function testLegacyMigration() {
  console.log('\n[3] 历史数据迁移');
  const file = path.join(tmp, 'legacy.db');
  const db = new DatabaseSync(file);
  db.exec(fs.readFileSync(path.join(ROOT, 'panel/src/db/migrations/001_init.sql'), 'utf8'));
  db.exec(`CREATE TABLE schema_migrations (
    version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at TEXT NOT NULL
  )`);
  db.prepare('INSERT INTO schema_migrations VALUES (1, ?, ?)').run('001_init.sql', nowIso());
  db.prepare(`INSERT INTO tasks
    (id, type, title, status, payload, result, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run('legacy-secret', 'runtime.install', '旧任务', 'success', '{}',
      JSON.stringify({ credentials: { password: 'legacy-password-canary' }, serviceName: 'redis-server' }), nowIso());
  db.prepare(`INSERT INTO tasks
    (id, type, title, status, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)`)
    .run('legacy-upload', 'cert.upload', '旧上传', 'queued',
      JSON.stringify({ keyPem: 'legacy-key-canary', certPem: 'legacy-cert', certId: 99 }), nowIso());
  db.prepare(`INSERT INTO sites
    (slug, name, domain, root_path, site_user, app_type, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run('legacy-site', '旧站点', 'legacy.example.com', '/www/xfm/legacy-site', 'xfm_legacy-site', 'static', nowIso(), nowIso());
  const siteId = Number(db.prepare('SELECT id FROM sites').get().id);
  db.prepare('INSERT INTO backups (site_id, path, created_at) VALUES (?, ?, ?)')
    .run(siteId, '/tmp/legacy-backup.tar.gz', nowIso());

  migrate(db);
  const secretTask = db.prepare('SELECT payload, result FROM tasks WHERE id = ?').get('legacy-secret');
  const upload = db.prepare('SELECT payload, status FROM tasks WHERE id = ?').get('legacy-upload');
  ok('迁移清除历史 result 密码', !secretTask.result.includes('legacy-password-canary') && !secretTask.result.includes('credentials'));
  ok('迁移清除历史 payload 私钥并使旧上传失败', !upload.payload.includes('legacy-key-canary') && upload.status === 'failed');
  db.prepare('DELETE FROM sites WHERE id = ?').run(siteId);
  const backup = db.prepare('SELECT site_id, site_slug, site_name FROM backups').get();
  ok('迁移后的备份在删站后保留快照', backup.site_id === null && backup.site_slug === 'legacy-site' && backup.site_name === '旧站点');
  ok('迁移可重复执行', migrate(db) === 0);
  db.close();
}

let server;
let db;
let base;
async function request(pathname, { method = 'GET', body, cookie = '', csrf = '', ip = '127.0.0.1' } = {}) {
  const headers = { 'Content-Type': 'application/json', 'X-Forwarded-For': ip };
  if (cookie) headers.Cookie = cookie;
  if (csrf && method !== 'GET') headers['X-CSRF-Token'] = csrf;
  const res = await fetch(`${base}${pathname}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON */ }
  return { status: res.status, json, text, cookies: res.headers.getSetCookie?.() || [] };
}

function cookieOf(res) {
  const value = res.cookies.find((line) => line.startsWith('xfm_sid='));
  return value ? value.split(';')[0] : '';
}

async function login(username, password, ip) {
  return request('/api/v1/auth/login', { method: 'POST', body: { username, password }, ip });
}

async function testPanelIntegration() {
  console.log('\n[4] 任务秘密、认证与备份集成');
  db = openDatabase();
  seedDatabase();
  const now = nowIso();
  db.run(`INSERT INTO runtimes
    (kind, version, status, is_default, created_at, updated_at) VALUES ('nginx', '1.26', 'active', 1, ?, ?)`, [now, now]);
  const admin = getUserByUsername('admin');
  createUser({ username: 'viewer', password: 'ViewerPass123!', role: 'viewer' });
  createUser({ username: 'operator', password: 'OperatorPass123!', role: 'operator' });
  createUser({ username: 'disabled', password: 'DisabledPass123!', role: 'viewer' });
  updateUser(getUserByUsername('disabled').id, { status: 'disabled' });

  startWorker();
  const created = createSite({
    name: '回归站点', slug: 'regression-site', domains: ['regression.example.com'], appType: 'static', sslMode: 'none',
  }, admin);
  assert.equal((await waitTask(created.task.id)).status, 'success');

  const keyCanary = `-----BEGIN PRIVATE KEY-----\nREGRESSION-KEY-${'x'.repeat(128)}\n-----END PRIVATE KEY-----`;
  const certPem = `-----BEGIN CERTIFICATE-----\n${'C'.repeat(128)}\n-----END CERTIFICATE-----`;
  const uploaded = uploadCertificate({
    siteId: created.site.id, domain: 'regression.example.com', certPem, keyPem: keyCanary,
  }, admin);
  assert.equal((await waitTask(uploaded.task.id)).status, 'success');
  const rawUpload = db.get('SELECT payload FROM tasks WHERE id = ?', [uploaded.task.id]).payload;
  ok('SQLite 任务 payload 不保存私钥', !rawUpload.includes('REGRESSION-KEY') && !rawUpload.includes('keyPem'));
  ok('上传接口返回的 task 不含私钥', !JSON.stringify(uploaded.task).includes('REGRESSION-KEY'));
  ok('任务详情公开 DTO 不含私钥', !JSON.stringify(getTask(uploaded.task.id)).includes('REGRESSION-KEY'));
  ok('任务列表公开 DTO 不含私钥', !JSON.stringify(listTasks()).includes('REGRESSION-KEY'));

  const resultCanary = 'RESULT-PASSWORD-CANARY';
  const originalInstall = handlers['runtime.install'];
  let resultTask;
  try {
    handlers['runtime.install'] = async () => ({
      kind: 'redis', version: '7', serviceName: 'redis-server', credentials: { password: resultCanary },
    });
    resultTask = createTask({
      type: 'runtime.install', title: '结果脱敏回归', targetType: 'runtime', targetId: 'redis:7',
      payload: { kind: 'redis', version: '7' },
    });
    assert.equal((await waitTask(resultTask.id)).status, 'success');
  } finally {
    handlers['runtime.install'] = originalInstall;
  }
  const rawResult = db.get('SELECT result FROM tasks WHERE id = ?', [resultTask.id]).result;
  ok('SQLite 任务 result 不保存服务密码', !rawResult.includes(resultCanary) && !rawResult.includes('credentials'));
  ok('公开 result 保留白名单字段', getTask(resultTask.id).result.serviceName === 'redis-server');

  const { app, handle } = createApp();
  for (const mw of middlewares()) app.use(mw);
  registerRoutes(app);
  server = await startServer({ app, handle });
  base = `http://127.0.0.1:${server.address().port}`;

  const roles = [
    ['viewer', 'ViewerPass123!', '10.0.0.11'],
    ['operator', 'OperatorPass123!', '10.0.0.12'],
    ['admin', ADMIN_PASSWORD, '10.0.0.13'],
  ];
  for (const [username, password, ip] of roles) {
    const auth = await login(username, password, ip);
    const cookie = cookieOf(auth);
    const list = await request('/api/v1/tasks?size=100', { cookie, ip });
    const detail = await request(`/api/v1/tasks/${uploaded.task.id}`, { cookie, ip });
    ok(`${username} 任务列表和详情均不泄露私钥`,
      auth.status === 200 && list.status === 200 && detail.status === 200
      && !list.text.includes('REGRESSION-KEY') && !detail.text.includes('REGRESSION-KEY'));
  }

  const missing = await login('__missing__', 'WrongPass123!', '10.0.1.1');
  const disabled = await login('disabled', 'DisabledPass123!', '10.0.1.2');
  ok('不存在与禁用账号返回统一认证错误',
    missing.status === 401 && disabled.status === 401
    && missing.json.error.code === disabled.json.error.code
    && missing.json.error.message === disabled.json.error.message);

  const windowIp = '10.0.2.1';
  for (let i = 0; i < 4; i += 1) await login('admin', 'WrongPass123!', windowIp);
  const old = new Date(Date.now() - 20 * 60 * 1000).toISOString();
  db.run('UPDATE login_throttle SET first_at = ? WHERE key IN (?, ?)', [old, `ip:${windowIp}`, `pair:admin@${windowIp}`]);
  await login('admin', 'WrongPass123!', windowIp);
  const afterWindow = await login('admin', ADMIN_PASSWORD, windowIp);
  ok('20 分钟前的失败不会累计成锁定', afterWindow.status === 200, `实际 ${afterWindow.status}`);

  const lockIp = '10.0.2.2';
  for (let i = 0; i < 5; i += 1) await login('admin', 'WrongPass123!', lockIp);
  const locked = await login('admin', ADMIN_PASSWORD, lockIp);
  ok('连续达到阈值仍会锁定', locked.status === 423, `实际 ${locked.status}`);

  const sessionIp = '10.0.3.1';
  const auth = await login('admin', ADMIN_PASSWORD, sessionIp);
  const cookie = cookieOf(auth);
  const token = cookie.slice('xfm_sid='.length);
  const sessionId = sha256(token);
  const before = db.get('SELECT expires_at FROM sessions WHERE id = ?', [sessionId]).expires_at;
  db.run('UPDATE sessions SET last_seen_at = ? WHERE id = ?', [old, sessionId]);
  const me = await request('/api/v1/auth/me', { cookie, ip: sessionIp });
  const after = db.get('SELECT expires_at FROM sessions WHERE id = ?', [sessionId]).expires_at;
  ok('滑动续期同时刷新会话 Cookie',
    me.status === 200 && new Date(after) > new Date(before)
    && me.cookies.some((line) => line.startsWith('xfm_sid=') && /Max-Age=\d+/.test(line)));

  const removed = deleteSite(created.site.id, { keepFiles: true, backup: true }, admin);
  assert.equal((await waitTask(removed.task.id)).status, 'success');
  const backup = db.get('SELECT * FROM backups WHERE site_slug = ?', ['regression-site']);
  ok('删除站点后备份元数据保留',
    Boolean(backup) && backup.site_id === null && backup.site_name === '回归站点'
    && backup.site_domain === 'regression.example.com');
  ok('删除站点后备份文件仍存在', Boolean(backup) && fs.existsSync(backup.path));
}

try {
  await testFsSafe();
  await testExec();
  testLegacyMigration();
  await testPanelIntegration();
} catch (err) {
  failed += 1;
  console.error(`\n测试异常：${err.stack || err.message}`);
} finally {
  stopWorker();
  if (server) await new Promise((resolve) => server.close(resolve));
  if (db) db.close();
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n回归结果：${passed} 通过 / ${failed} 失败\n`);
process.exit(failed === 0 ? 0 : 1);
