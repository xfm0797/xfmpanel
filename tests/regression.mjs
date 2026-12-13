#!/usr/bin/env node
/**
 * 安全与可靠性回归测试：
 *   - 单元：fs-safe no-follow、exec 输出上限/进程组/取消信号
 *   - 集成：任务 DTO 脱敏、SQLite 不落秘密、认证统一 401、限流滑动窗口、
 *           会话 Cookie 续期、删站后备份元数据保留
 *
 * 用法：node tests/regression.mjs  （会自行启动 stub 面板，不污染仓库 data）
 */

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { assertNoSymlink, ensureDir, writeAtomic, readTail, removeIfExists, PathError }
  from '../agent/src/lib/fs-safe.js';
import { run, ExecError, execSignalStore } from '../agent/src/lib/exec.js';
import { sha256 } from '../panel/src/lib/crypto.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, '..');

let passed = 0;
let failed = 0;
function section(name) { console.log(`\n[${name}]`); }
function ok(name, cond, detail) {
  if (cond) { passed += 1; console.log(`  ✓ ${name}`); }
  else { failed += 1; console.error(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`); }
}
async function expectReject(name, fn, re) {
  try { await fn(); ok(name, false, '未抛出'); }
  catch (e) { ok(name, re ? re.test(e.message) : true, e.message); }
}

/* ---------- 单元：fs-safe no-follow ---------- */
function unitFsSafe() {
  section('单元：fs-safe no-follow');
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-fs-'));
  const outside = path.join(base, 'outside.txt');
  fs.writeFileSync(outside, 'OUTSIDE');

  // 正常路径可用
  const goodDir = path.join(base, 'good');
  ensureDir(goodDir);
  const goodFile = path.join(goodDir, 'a.log');
  writeAtomic(goodFile, 'l1\nl2\nl3\n');
  ok('正常写入与日志读取可用', readTail(goodFile, 2).includes('l3'));

  // 最终文件符号链接被拒绝
  const linkFile = path.join(base, 'link.log');
  fs.symlinkSync(outside, linkFile);
  expectReject('最终日志文件符号链接被拒绝', () => readTail(linkFile), /符号链接/);
  expectReject('符号链接文件不会被写入', () => writeAtomic(linkFile, 'x'), /符号链接/);
  expectReject('符号链接文件不会被删除', () => removeIfExists(linkFile), /符号链接/);
  expectReject('assertNoSymlink 拒绝最终链接', () => assertNoSymlink(linkFile), /符号链接/);

  // 父目录符号链接被拒绝
  const realSub = path.join(base, 'real');
  fs.mkdirSync(realSub);
  const linkDir = path.join(base, 'linkdir');
  fs.symlinkSync(realSub, linkDir);
  expectReject('父目录符号链接读取被拒绝', () => readTail(path.join(linkDir, 'x')), /符号链接/);
  expectReject('符号链接目录不会被 chmod/创建', () => ensureDir(path.join(linkDir, 'child')), /符号链接/);

  ok('外部文件未被改动', fs.readFileSync(outside, 'utf8') === 'OUTSIDE');
  fs.rmSync(base, { recursive: true, force: true });
}

/* ---------- 单元：exec 输出 / 进程组 / 取消 ---------- */
async function unitExec() {
  section('单元：exec 输出与进程组');
  const big = await run('sh', ['-c', 'yes | head -c 3000000'], { timeout: 10000, allowFailure: true });
  ok('stdout 保留上限为 1 MiB', big.stdout.length <= 1024 * 1024 + 65536 && big.stdout.length > 0);
  ok('stdout 保留末尾内容', /y/.test(big.stdout.slice(-10)));

  // onLine 长行缓冲上限：无换行的大输出不应导致异常或超长回调
  let maxLine = 0;
  await run('sh', ['-c', 'head -c 3000000 /dev/zero | tr "\\0" "x"'], {
    timeout: 10000, allowFailure: true, onLine: (l) => { maxLine = Math.max(maxLine, l.length); },
  });
  ok('长行 onLine 缓冲有上限', maxLine <= 64 * 1024);

  // 超时返回 EXEC_TIMEOUT
  let err;
  try { await run('sh', ['-c', 'sleep 731'], { timeout: 250 }); } catch (e) { err = e; }
  ok('超时返回 EXEC_TIMEOUT', err instanceof ExecError && err.code === 'EXEC_TIMEOUT');

  // 超时终止整个进程组（含子孙）：用唯一时长 731，避免误判系统进程
  try { await run('sh', ['-c', 'sleep 731 & sleep 731'], { timeout: 250 }); } catch { /* ignore */ }
  await new Promise((r) => setTimeout(r, 400));
  let leftover = '';
  try { leftover = execFileSync('pgrep', ['-f', 'sleep 731'], { encoding: 'utf8' }).trim(); } catch {}
  for (const pid of leftover.split('\n').filter(Boolean)) {
    try { process.kill(Number(pid), 'SIGKILL'); } catch {}
  }
  ok('超时终止整个进程组', leftover === '', leftover);

  // 显式 AbortSignal 取消
  const ac = new AbortController();
  const p = run('sh', ['-c', 'sleep 731'], { signal: ac.signal });
  setTimeout(() => ac.abort(), 200);
  let sigErr;
  try { await p; } catch (e) { sigErr = e; }
  ok('断连使用的 AbortSignal 可取消命令', sigErr instanceof ExecError && sigErr.code === 'EXEC_TIMEOUT');

  // AsyncLocalStorage 传播（agent 连接级机制）
  const ac2 = new AbortController();
  const p2 = execSignalStore.run(ac2.signal, () => run('sh', ['-c', 'sleep 731']));
  setTimeout(() => ac2.abort(), 200);
  let storeErr;
  try { await p2; } catch (e) { storeErr = e; }
  ok('连接级信号经 AsyncLocalStorage 传播', storeErr instanceof ExecError && storeErr.code === 'EXEC_TIMEOUT');
}

/* ---------- 集成：启动 stub 面板 ---------- */
function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
  });
}

async function startPanel({ tmp, dbPath, concurrency, secretKey } = {}) {
  const port = await freePort();
  const workTmp = tmp || fs.mkdtempSync(path.join(os.tmpdir(), 'reg-panel-'));
  const workDb = dbPath || path.join(workTmp, 'panel.db');
  const logFile = path.join(workTmp, `server-${port}.log`);
  const env = {
    ...process.env,
    XFMP_ENV: 'dev',
    XFMP_DATA_DIR: workTmp,
    XFMP_DB: workDb,
    XFMP_LOG_DIR: path.join(workTmp, 'logs'),
    XFMP_PORT: String(port),
    XFMP_BIND: '127.0.0.1',
    XFMP_AGENT_MODE: 'stub',
    XFMP_ADMIN_PASSWORD: 'Regress2026!',
    XFMP_TASK_POLL_MS: '100',
  };
  if (concurrency !== undefined) env.XFMP_TASK_CONCURRENCY = String(concurrency);
  if (secretKey) env.XFMP_SECRET_KEY = secretKey;
  const child = spawn('node', ['panel/src/server.js'], {
    env, cwd: REPO, stdio: ['ignore', 'pipe', 'pipe'], detached: true,
  });
  const logStream = fs.createWriteStream(logFile);
  child.stdout.pipe(logStream); child.stderr.pipe(logStream);

  const base = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (!child.killed && child.exitCode !== null) break;
    try {
      const r = await fetch(`${base}/api/v1/system/health`);
      if (r.status === 200) return { base, tmp: workTmp, dbPath: workDb, child, logFile, port };
    } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 200));
  }
  const tail = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').slice(-2000) : '';
  try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  throw new Error(`面板启动失败\n${tail}`);
}

/** 优雅停止面板（SIGTERM → 等待退出 → 兜底 SIGKILL），确保 WAL 关闭后可安全重启 */
function stopPanel(panel) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => { if (done) return; done = true; resolve(); };
    panel.child.on('exit', finish);
    try { process.kill(-panel.child.pid, 'SIGTERM'); } catch { finish(); return; }
    setTimeout(() => {
      try { process.kill(-panel.child.pid, 'SIGKILL'); } catch {}
      finish();
    }, 5000);
  });
}

async function waitTask(api, taskId, timeoutMs = 30000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const { json } = await api(`/api/v1/tasks/${taskId}`);
    const t = json?.data;
    if (t && !['queued', 'running'].includes(t.status)) return t;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`任务 ${taskId} 超时`);
}

function makeApi(base) {
  let cookie = '';
  let csrf = '';
  async function call(pathname, { method = 'GET', body } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (cookie) headers.Cookie = cookie;
    if (csrf && method !== 'GET') headers['X-CSRF-Token'] = csrf;
    const res = await fetch(`${base}${pathname}`, {
      method, headers, body: body ? JSON.stringify(body) : undefined,
    });
    const setCookies = res.headers.getSetCookie?.() || [];
    const sid = setCookies.find((c) => c.startsWith('xfm_sid=')) || null;
    if (sid) cookie = sid.split(';')[0];
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { status: res.status, json, text, setCookies, sidCookie: sid };
  }
  call.login = (u, p) => call('/api/v1/auth/login', { method: 'POST', body: { username: u, password: p } });
  call.cookie = () => cookie;
  call.useCookie = (c) => { cookie = c; };
  call.csrf = (v) => { if (v !== undefined) csrf = v; return csrf; };
  return call;
}

/* ---------- 集成测试主体 ---------- */
async function integration() {
  section('集成：任务秘密、认证与备份');
  const panel = await startPanel();
  const { base, dbPath, child, tmp } = panel;
  let dbConn;
  try {
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA busy_timeout=5000');
    dbConn = db;
    const runSql = (sql, params = []) => (params.length ? db.prepare(sql).run(...params) : db.exec(sql));
    const api = makeApi(base);

    // 登录管理员
    const login = await api.login('admin', 'Regress2026!');
    ok('管理员登录成功', login.status === 200 && login.json?.data?.csrfToken);
    api.csrf(login.json?.data?.csrfToken);

    const clearThrottle = () => runSql('DELETE FROM login_throttle');

    /* 认证：账号枚举消除 */
    clearThrottle();
    const nobody = await api.login('__nobody__', 'Whatever2026!');
    const wrongPw = await api.login('admin', 'WrongPass2026!');
    ok('不存在账号返回 401', nobody.status === 401);
    ok('错误密码返回 401', wrongPw.status === 401);
    ok('不存在与错误密码响应消息一致',
      nobody.json?.error?.message === wrongPw.json?.error?.message);

    // 创建一个禁用账号，验证其正确密码登录也返回统一 401（而非 403）
    const cu = await api('/api/v1/users', { method: 'POST', body: { username: 'disabledusr', password: 'Disabled2026!', role: 'operator' } });
    ok('创建测试用户成功', cu.status === 201, cu.text);
    if (cu.status === 201) {
      const uid = cu.json?.data?.id;
      const dis = await api(`/api/v1/users/${uid}`, { method: 'PATCH', body: { status: 'disabled' } });
      ok('禁用用户成功', dis.status === 200, dis.text);
      const disLogin = await api.login('disabledusr', 'Disabled2026!');
      ok('禁用账号返回统一 401（非 403）', disLogin.status === 401, `实际 ${disLogin.status}`);
    }

    /* 限流：滑动窗口——20 分钟前的失败不应累计成锁定 */
    clearThrottle();
    const oldAt = new Date(Date.now() - 20 * 60000).toISOString();
    runSql('INSERT INTO login_throttle (key, count, first_at) VALUES (?, ?, ?)', ['ip:127.0.0.1', 4, oldAt]);
    runSql('INSERT INTO login_throttle (key, count, first_at) VALUES (?, ?, ?)', ['pair:admin@127.0.0.1', 4, oldAt]);
    const afterOld = await api.login('admin', 'Regress2026!');
    ok('20 分钟前的失败不会累计成锁定', afterOld.status === 200, `实际 ${afterOld.status}`);

    /* 限流：连续达到阈值仍会锁定 */
    clearThrottle();
    let last;
    for (let i = 0; i < 5; i += 1) last = await api.login('admin', 'WrongPass2026!');
    // 第 5 次失败触发锁定（写入 blocked_until），下一次请求应返回 423
    last = await api.login('admin', 'WrongPass2026!');
    ok('连续达到阈值后响应为锁定 423', last?.status === 423, `实际 ${last?.status}`);
    clearThrottle();
    const relogin = await api.login('admin', 'Regress2026!');
    ok('清理限流后可重新登录', relogin.status === 200, `实际 ${relogin.status}`);
    api.csrf(relogin.json?.data?.csrfToken);

    /* 任务秘密：上传证书的私钥不落库、不随 DTO 泄露 */
    // 装环境 + 建站（与冒烟一致的 stub 路径）
    const instN = await api('/api/v1/runtimes/install', { method: 'POST', body: { kind: 'nginx', version: '1.26' } });
    if (instN.status === 202) await waitTask(api, instN.json.data.task.id);
    const instP = await api('/api/v1/runtimes/install', { method: 'POST', body: { kind: 'php', version: '8.3' } });
    if (instP.status === 202) await waitTask(api, instP.json.data.task.id);

    const slug = `reg-${Date.now().toString(36).slice(-6)}`;
    const domain = `${slug}.example.com`;
    const create = await api('/api/v1/sites', {
      method: 'POST',
      body: { name: '回归站点', slug, domains: [domain], appType: 'php', phpVersion: '8.3', sslMode: 'none' },
    });
    ok('创建站点返回 201', create.status === 201, create.text);
    const siteId = create.json?.data?.site?.id;
    await waitTask(api, create.json.data.task.id);

    const CANARY = 'CANARY-KEY-7f3a9c';
    const keyPem = `-----BEGIN PRIVATE KEY-----\n${CANARY}\n-----END PRIVATE KEY-----`;
    const certPem = `-----BEGIN CERTIFICATE-----\n${'B'.repeat(120)}\n-----END CERTIFICATE-----`;
    const upload = await api('/api/v1/certificates/upload', {
      method: 'POST', body: { siteId, domain, certPem, keyPem },
    });
    ok('上传证书任务已创建', upload.status === 202, upload.text);
    const upTask = await waitTask(api, upload.json.data.task.id);
    ok('上传任务执行成功', upTask.status === 'success', upTask.error);

    // API 返回值不含 canary
    const detail = await api(`/api/v1/tasks/${upTask.id}`);
    const list = await api('/api/v1/tasks');
    const bodyText = JSON.stringify(detail.json) + JSON.stringify(list.json);
    ok('任务详情公开 DTO 不含私钥', !bodyText.includes(CANARY));
    ok('任务列表公开 DTO 不含私钥', !JSON.stringify(list.json).includes(CANARY));

    // SQLite 行不含 canary
    const row = db.prepare('SELECT payload, result FROM tasks WHERE id = ?').get(upTask.id);
    const raw = `${row.payload || ''}${row.result || ''}`;
    ok('SQLite 任务 payload/result 不保存私钥', !raw.includes(CANARY));

    // viewer / operator 也看不到
    for (const [role, pwd] of [['viewer', 'Viewer2026!'], ['operator', 'Operator2026!']]) {
      const u = await api('/api/v1/users', { method: 'POST', body: { username: `${role}usr`, password: pwd, role } });
      ok(`创建 ${role} 用户`, u.status === 201, u.text);
      const l = await api.login(`${role}usr`, pwd);
      ok(`${role} 登录成功`, l.status === 200, `实际 ${l.status}`);
      const vCookie = api.cookie();
      // 用该角色 cookie 重新请求（makeApi 共享 cookie，这里直接用当前已切换）
      const d = await api(`/api/v1/tasks/${upTask.id}`);
      ok(`${role} 任务详情不泄露私钥`, !JSON.stringify(d.json).includes(CANARY), d.status);
      // 恢复管理员 cookie
      const adminLogin = await api.login('admin', 'Regress2026!');
      api.csrf(adminLogin.json?.data?.csrfToken);
    }

    /* 历史数据脱敏：直接注入带秘密的历史任务，DTO 必须清洗 */
    runSql(`INSERT INTO tasks (id,type,title,status,priority,payload,result,created_at) VALUES (?,?,?,?,?,?,?,?)`, [
      'hist-poison', 'runtime.install', '历史任务', 'success', 5,
      JSON.stringify({ keyPem: CANARY + '-HIST' }),
      JSON.stringify({ credentials: { password: CANARY + '-PW' }, ok: true }),
      new Date().toISOString(),
    ]);
    const hist = await api('/api/v1/tasks/hist-poison');
    ok('历史任务 DTO 清洗 payload 私钥', !JSON.stringify(hist.json).includes(CANARY + '-HIST'));
    ok('历史任务 DTO 清洗 result 密码', !JSON.stringify(hist.json).includes(CANARY + '-PW'));
    runSql('DELETE FROM tasks WHERE id = ?', ['hist-poison']);

    /* 会话续期：last_seen_at 老旧后，请求应刷新 Cookie */
    clearThrottle();
    const rl = await api.login('admin', 'Regress2026!');
    api.csrf(rl.json?.data?.csrfToken);
    const token = /xfm_sid=([^;]+)/.exec(api.cookie())?.[1];
    if (token) {
      const oldSeen = new Date(Date.now() - 10 * 60000).toISOString();
      runSql('UPDATE sessions SET last_seen_at = ? WHERE id = ?', [oldSeen, sha256(token)]);
      const me = await api('/api/v1/auth/me');
      ok('滑动续期同时刷新会话 Cookie', me.sidCookie !== null, me.setCookies.join(','));
    } else {
      ok('滑动续期同时刷新会话 Cookie', false, '未拿到 cookie token');
    }

    /* 备份元数据：删站后保留 */
    const before = db.prepare('SELECT COUNT(*) c FROM backups WHERE site_id = ?').get(siteId).c;
    ok('删站前备份计数为 0', before === 0);
    const del = await api(`/api/v1/sites/${siteId}?keepFiles=1&backup=1`, { method: 'DELETE' });
    ok('删除站点请求被接受', del.status === 200, del.text);
    await waitTask(api, del.json.data.task.id);
    const b = db.prepare('SELECT site_id, site_slug, site_name, path FROM backups ORDER BY id DESC LIMIT 1').get();
    ok('删除站点后备份元数据保留', Boolean(b), '未找到备份行');
    if (b) {
      ok('备份 site_id 已置空（站点快照保留）', b.site_id === null, `site_id=${b.site_id}`);
      ok('备份保留站点 slug 快照', b.site_slug === slug, b.site_slug);
      ok('备份文件路径已记录', Boolean(b.path));
    }

    // 备份列表 API 应能查到这条删站后保留的备份（含 slug 快照，不再是孤儿数据）
    const blist = await api('/api/v1/backups');
    ok('备份列表 API 返回数组', Array.isArray(blist.json?.data?.items), blist.text);
    const found = blist.json?.data?.items?.find((x) => x.siteSlug === slug);
    ok('备份列表包含删站后保留的快照', Boolean(found), JSON.stringify(blist.json?.data?.items));
    if (found) {
      ok('列表项 siteId 已置空但 slug 快照保留', found.siteId === null && found.siteSlug === slug);
      ok('列表项暴露文件路径', Boolean(found.path));
    }

    fs.rmSync(tmp, { recursive: true, force: true });
  } finally {
    try { dbConn?.close(); } catch {}
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  }
}

/* ---------- 单元：secret-store 加解密 ---------- */
async function unitSecretStore() {
  section('单元：secret-store 加解密');
  // 用环境变量固定主密钥，避免在仓库 data/ 下落盘 master.key
  const prev = process.env.XFMP_SECRET_KEY;
  process.env.XFMP_SECRET_KEY = 'a'.repeat(64);
  try {
    const { encryptSecret, decryptSecret } = await import('../panel/src/lib/secret-store.js');
    const plain = JSON.stringify({ keyPem: 'CANARY-ROUNDTRIP', password: 'pw' });
    const enc = encryptSecret(plain);
    ok('加密结果非空且不含明文', Boolean(enc) && enc !== plain && !enc.includes('CANARY-ROUNDTRIP'));
    ok('解密还原明文', decryptSecret(enc) === plain);
    const tampered = enc.slice(0, -4) + 'AAAA';
    let threw = false;
    try { decryptSecret(tampered); } catch { threw = true; }
    ok('篡改密文抛出异常', threw);
  } finally {
    if (prev === undefined) delete process.env.XFMP_SECRET_KEY;
    else process.env.XFMP_SECRET_KEY = prev;
  }
}

/* ---------- 集成：任务秘密跨面板重启恢复 ---------- */
async function integrationRestart() {
  section('集成：任务秘密重启恢复');
  const SECRET = 'b'.repeat(64); // 固定主密钥，三阶段共用，确保可解密
  const ADMIN = 'Regress2026!';
  let panel = null;
  let tmpDir = null;
  try {
    // 阶段 A：正常启动，装好运行环境并建站点
    panel = await startPanel({ concurrency: 2, secretKey: SECRET });
    tmpDir = panel.tmp;
    let db = new DatabaseSync(panel.dbPath);
    db.exec('PRAGMA busy_timeout=5000');
    const api = makeApi(panel.base);
    const login = await api.login('admin', ADMIN);
    ok('重启恢复-A 管理员登录', login.status === 200, login.text);
    api.csrf(login.json?.data?.csrfToken);

    const instN = await api('/api/v1/runtimes/install', { method: 'POST', body: { kind: 'nginx', version: '1.26' } });
    if (instN.status === 202) await waitTask(api, instN.json.data.task.id);
    const instP = await api('/api/v1/runtimes/install', { method: 'POST', body: { kind: 'php', version: '8.3' } });
    if (instP.status === 202) await waitTask(api, instP.json.data.task.id);

    const slug = `rr-${Date.now().toString(36).slice(-6)}`;
    const domain = `${slug}.example.com`;
    const create = await api('/api/v1/sites', {
      method: 'POST',
      body: { name: '重启恢复站点', slug, domains: [domain], appType: 'php', phpVersion: '8.3', sslMode: 'none' },
    });
    ok('重启恢复-A 创建站点', create.status === 201, create.text);
    const siteId = create.json?.data?.site?.id;
    await waitTask(api, create.json.data.task.id);
    db.close();
    await stopPanel(panel);
    panel = null;

    // 阶段 B：以并发 0 重启，上传证书任务保持 queued，秘密加密落盘且无明文
    panel = await startPanel({ tmp: tmpDir, dbPath: path.join(tmpDir, 'panel.db'), concurrency: 0, secretKey: SECRET });
    db = new DatabaseSync(panel.dbPath);
    db.exec('PRAGMA busy_timeout=5000');
    const api2 = makeApi(panel.base);
    const l2 = await api2.login('admin', ADMIN);
    api2.csrf(l2.json?.data?.csrfToken);

    const CANARY = 'CANARY-RESTART-9c4f';
    const keyPem = `-----BEGIN PRIVATE KEY-----\n${CANARY}\n-----END PRIVATE KEY-----`;
    const certPem = `-----BEGIN CERTIFICATE-----\n${'C'.repeat(120)}\n-----END CERTIFICATE-----`;
    const upload = await api2('/api/v1/certificates/upload', {
      method: 'POST', body: { siteId, domain, certPem, keyPem },
    });
    ok('重启恢复-B 上传任务已创建', upload.status === 202, upload.text);
    const taskId = upload.json?.data?.task?.id;
    await new Promise((r) => setTimeout(r, 800)); // 并发 0 下任务不应被执行
    const queued = (await api2(`/api/v1/tasks/${taskId}`)).json?.data;
    ok('重启恢复-B 任务保持排队（未执行）', queued?.status === 'queued', `实际 ${queued?.status}`);

    const row = db.prepare('SELECT payload FROM tasks WHERE id = ?').get(taskId);
    ok('重启恢复-B tasks.payload 不含明文私钥', !String(row?.payload || '').includes(CANARY));
    const sec = db.prepare('SELECT data FROM task_secrets WHERE task_id = ?').get(taskId);
    ok('重启恢复-B 秘密已加密落盘', Boolean(sec), 'task_secrets 无记录');
    if (sec) ok('重启恢复-B 密文不含明文私钥', !String(sec.data).includes(CANARY));
    db.close();
    await stopPanel(panel);
    panel = null;

    // 阶段 C：恢复并发 2 重启，排队任务凭恢复的秘密执行成功并实际写出私钥
    panel = await startPanel({ tmp: tmpDir, dbPath: path.join(tmpDir, 'panel.db'), concurrency: 2, secretKey: SECRET });
    const api3 = makeApi(panel.base);
    const l3 = await api3.login('admin', ADMIN);
    api3.csrf(l3.json?.data?.csrfToken);
    const done = await waitTask(api3, taskId, 30000);
    ok('重启恢复-C 任务凭恢复秘密执行成功', done?.status === 'success', done?.error);

    const keyFile = path.join(tmpDir, 'certs', slug, `${domain}.key`);
    const keyContent = fs.existsSync(keyFile) ? fs.readFileSync(keyFile, 'utf8') : '';
    ok('重启恢复-C 恢复的私钥被实际使用', keyContent.includes(CANARY), keyContent.slice(0, 60));

    db = new DatabaseSync(panel.dbPath);
    db.exec('PRAGMA busy_timeout=5000');
    const remain = db.prepare('SELECT COUNT(*) c FROM task_secrets WHERE task_id = ?').get(taskId).c;
    ok('重启恢复-C 执行后秘密记录已清除', remain === 0, `剩余 ${remain}`);
    db.close();
  } finally {
    if (panel) { try { await stopPanel(panel); } catch { /* ignore */ } }
    if (tmpDir) { try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ } }
  }
}

async function main() {
  unitFsSafe();
  await unitExec();
  await unitSecretStore();
  await integration();
  await integrationRestart();
  console.log(`\n回归结果：${passed} 通过 / ${failed} 失败\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('\n回归测试异常中断：', err?.stack || err?.message || err);
  process.exit(1);
});
