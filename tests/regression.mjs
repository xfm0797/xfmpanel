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
import { esc } from '../panel/web/assets/ui.js';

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

      // P2-5: 文件存在性标记 + 下载端点
      ok('列表项 fileExists=true（文件真实存在）', found.fileExists === true, JSON.stringify(found));
      const dlNoAuth = await fetch(`${base}/api/v1/backups/${found.id}/download`);
      ok('未登录下载备份返回 401', dlNoAuth.status === 401, `status=${dlNoAuth.status}`);
      const dl = await fetch(`${base}/api/v1/backups/${found.id}/download`, { headers: { Cookie: api.cookie() } });
      ok('登录后下载备份返回 200', dl.status === 200, `status=${dl.status}`);
      ok('下载响应 Content-Disposition 为 attachment',
        /attachment/i.test(dl.headers.get('content-disposition') || ''), dl.headers.get('content-disposition'));
      const dlBuf = Buffer.from(await dl.arrayBuffer());
      ok('下载内容与备份文件一致', dlBuf.toString('utf8') === `stub backup of ${slug}`, `len=${dlBuf.length}`);

      // 删除磁盘文件后：fileExists 变 false，下载返回 404
      fs.unlinkSync(found.path);
      const blist2 = await api('/api/v1/backups');
      const found2 = blist2.json?.data?.items?.find((x) => x.id === found.id);
      ok('文件删除后列表 fileExists=false', found2 && found2.fileExists === false, JSON.stringify(found2));
      const dl2 = await fetch(`${base}/api/v1/backups/${found.id}/download`, { headers: { Cookie: api.cookie() } });
      ok('文件删除后下载返回 404', dl2.status === 404, `status=${dl2.status}`);
      const dl3 = await fetch(`${base}/api/v1/backups/999999/download`, { headers: { Cookie: api.cookie() } });
      ok('不存在的备份下载返回 404', dl3.status === 404, `status=${dl3.status}`);
    }

    /* P3-3: 审计日志导出（CSV / JSONL 流式 + 权限 + 过滤） */
    const expNoAuth = await fetch(`${base}/api/v1/audit/export`);
    ok('未登录导出审计返回 401', expNoAuth.status === 401, `status=${expNoAuth.status}`);
    const csv = await fetch(`${base}/api/v1/audit/export?format=csv`, { headers: { Cookie: api.cookie() } });
    ok('登录导出审计 CSV 返回 200', csv.status === 200, `status=${csv.status}`);
    ok('CSV Content-Type 为 text/csv', /text\/csv/.test(csv.headers.get('content-type') || ''));
    ok('CSV Content-Disposition 为 attachment', /attachment/i.test(csv.headers.get('content-disposition') || ''));
    const csvText = await csv.text();
    const csvRows = csvText.split('\n').filter((l) => l.length > 0);
    ok('CSV 首行是表头（含 at,action）', /^at,action/.test(csvRows[0] || ''), csvRows[0]);
    ok('CSV 含数据行且出现 auth.login 动作', csvRows.length >= 2 && csvText.includes('auth.login'), `rows=${csvRows.length}`);
    const jsonl = await fetch(`${base}/api/v1/audit/export?format=jsonl`, { headers: { Cookie: api.cookie() } });
    const jlRows = (await jsonl.text()).split('\n').filter((l) => l.length > 0);
    ok('JSONL 每行均可解析且带 action 字段', jlRows.length > 0 && jlRows.every((l) => { try { return typeof JSON.parse(l).action === 'string'; } catch { return false; } }), jlRows[0]);
    const filt = await fetch(`${base}/api/v1/audit/export?format=jsonl&action=site`, { headers: { Cookie: api.cookie() } });
    const fRows = (await filt.text()).split('\n').filter((l) => l.length > 0);
    ok('action 前缀过滤仅返回匹配动作', fRows.every((l) => { try { return JSON.parse(l).action.startsWith('site'); } catch { return false; } }), fRows[0]);

    fs.rmSync(tmp, { recursive: true, force: true });
  } finally {
    try { dbConn?.close(); } catch {}
    try { process.kill(-child.pid, 'SIGKILL'); } catch {}
  }
}

/* ---------- 单元：任务执行超时兜底 ---------- */
async function unitTaskTimeout() {
  section('单元：任务执行超时兜底');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xfm-to-'));
  // 必须在动态 import panel 模块前设置 env：config 在模块加载时读取并冻结，之后缓存。
  // 本段需先于任何 panel config 加载执行，因此排在 unitSecretStore 之前。
  const envPrev = {};
  for (const k of ['XFMP_DATA_DIR', 'XFMP_DB', 'XFMP_TASK_TIMEOUT_MS',
    'XFMP_TASK_POLL_MS', 'XFMP_TASK_CONCURRENCY', 'XFMP_SECRET_KEY', 'XFMP_AGENT_MODE']) {
    envPrev[k] = process.env[k];
  }
  process.env.XFMP_DATA_DIR = dir;
  process.env.XFMP_DB = path.join(dir, 'test.db');
  process.env.XFMP_TASK_TIMEOUT_MS = '500';
  process.env.XFMP_TASK_POLL_MS = '25';
  process.env.XFMP_TASK_CONCURRENCY = '1';
  process.env.XFMP_SECRET_KEY = 'c'.repeat(64);
  process.env.XFMP_AGENT_MODE = 'stub';

  const waitFor = async (fn, timeoutMs) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const v = fn();
      if (v) return v;
      await new Promise((r) => setTimeout(r, 15));
    }
    return null;
  };

  let dbMod, tasks;
  try {
    dbMod = await import('../panel/src/db/index.js');
    tasks = await import('../panel/src/services/tasks.js');
    const { handlers } = await import('../panel/src/services/handlers.js');

    let hangAborted = false;
    handlers['test.hang'] = async (ctx) => {
      ctx.signal.addEventListener('abort', () => { hangAborted = true; }, { once: true });
      await new Promise(() => {}); // 永不返回，模拟 handler 卡死
    };
    handlers['test.fast'] = async () => ({ ok: true });
    handlers['test.fail'] = async () => { throw new Error('boom'); };

    dbMod.openDatabase();
    tasks.startWorker();

    // 1. hang 任务超时 → failed，且 ctx.signal 被 abort（可经 agentHooks 传到 exec）
    const t1 = tasks.createTask({ type: 'test.hang', title: 'hang' });
    const f1 = await waitFor(() => {
      const t = tasks.getTask(t1.id);
      return t && t.status === 'failed' ? t : null;
    }, 3000);
    ok('hang 任务超时后标记 failed', !!f1, f1?.status);
    ok('超时错误信息已记录', /超时/.test(f1?.error || ''), f1?.error);
    ok('超时触发 ctx.signal abort', hangAborted === true, String(hangAborted));

    // 2. 超时后 running 槽释放：并发=1，后续 fast 任务能跑成功（证明槽未被永久占用）
    const t2 = tasks.createTask({ type: 'test.fast', title: 'fast' });
    const s2 = await waitFor(() => {
      const t = tasks.getTask(t2.id);
      return t && t.status === 'success' ? t : null;
    }, 3000);
    ok('超时释放槽后短任务成功执行', !!s2, s2?.status);

    // 3. 普通失败任务走正常失败路径，不误判为超时
    const t3 = tasks.createTask({ type: 'test.fail', title: 'fail' });
    const f3 = await waitFor(() => {
      const t = tasks.getTask(t3.id);
      return t && (t.status === 'success' || t.status === 'failed') ? t : null;
    }, 3000);
    ok('普通失败任务标记 failed', f3?.status === 'failed', f3?.status);
    ok('普通失败错误不含超时字样', !/超时/.test(f3?.error || ''), f3?.error);
  } finally {
    try { tasks?.stopWorker(); } catch { /* ignore */ }
    try { dbMod?.getDb?.()?.close(); } catch { /* ignore */ }
    for (const [k, v] of Object.entries(envPrev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(dir, { recursive: true, force: true });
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

/* ---------- 单元：settings 敏感字段加密落盘 ---------- */
async function unitSettingsEncryption() {
  section('单元：settings 敏感字段加密落盘');
  // 用独立子进程跑探针：config 在父进程已被 unitTaskTimeout 冻结，子进程拥有全新
  // 模块图与 env，避免 ESM 缓存导致 dataDir/dbPath 串扰。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xfm-setenc-'));
  const probe = path.join(dir, 'probe.mjs');
  const key = 'e'.repeat(64);
  const probeSrc = `import { openDatabase } from '${REPO}/panel/src/db/index.js';
import { getSetting, getSettings, setSetting, isSensitiveSettingKey } from '${REPO}/panel/src/db/seed.js';

const db = openDatabase();
const raw = (key) => db.get('SELECT value FROM settings WHERE key = ?', [key])?.value;
const rawSet = (key, value) => db.run(
  'INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
  [key, value, new Date().toISOString()],
);

const out = {};

setSetting('smtp.password', 'SUPER-SECRET-123');
setSetting('notify.webhookUrl', 'https://example.com/hook');
setSetting('alert.token', 'tok-abc-456');
setSetting('integrations.githubApiKey', 'ghp_zzz');
setSetting('smtp.username', 'user@example.com');

out.pwdRead = getSetting('smtp.password');
out.urlRead = getSetting('notify.webhookUrl');
out.tokenRead = getSetting('alert.token');
out.ghRead = getSetting('integrations.githubApiKey');
out.userRead = getSetting('smtp.username');

out.pwdRaw = raw('smtp.password');
out.urlRaw = raw('notify.webhookUrl');
out.tokenRaw = raw('alert.token');
out.ghRaw = raw('integrations.githubApiKey');

out.pwdHasPrefix = String(out.pwdRaw).startsWith('enc:v1:');
out.urlHasPrefix = String(out.urlRaw).startsWith('enc:v1:');

setSetting('alert.token', '');
out.tokenClearedRaw = raw('alert.token');
out.tokenClearedRead = getSetting('alert.token');

const all = getSettings();
out.allPwd = all['smtp.password'];
out.allUrl = all['notify.webhookUrl'];

const smtp = getSettings('smtp.');
out.smtpPwd = smtp['smtp.password'];

rawSet('x.corrupt', 'enc:v1:not-valid-base64!!!');
let threw = false;
let corruptRead = null;
try { corruptRead = getSetting('x.corrupt', 'FALLBACK-X'); } catch { threw = true; }
out.corruptThrew = threw;
out.corruptRead = corruptRead;

out.mPwd = isSensitiveSettingKey('smtp.password');
out.mUrl = isSensitiveSettingKey('notify.webhookUrl');
out.mSecret = isSensitiveSettingKey('notify.webhookSecret');
out.mToken = isSensitiveSettingKey('alert.token');
out.mApiKey = isSensitiveSettingKey('integrations.githubApiKey');
out.mPanel = isSensitiveSettingKey('panel.name');
out.mUser = isSensitiveSettingKey('smtp.username');

out.missing = getSetting('does.not.exist', 'fb');

process.stdout.write(JSON.stringify(out));
`;
  fs.writeFileSync(probe, probeSrc);
  const env = {
    ...process.env,
    XFMP_ENV: 'dev',
    XFMP_DATA_DIR: dir,
    XFMP_DB: path.join(dir, 't.db'),
    XFMP_LOG_DIR: path.join(dir, 'logs'),
    XFMP_SECRET_KEY: key,
  };
  let stdout = '';
  let spawnErr = null;
  try {
    stdout = execFileSync('node', [probe], { cwd: REPO, env, encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    spawnErr = e;
    stdout = `${e.stdout || ''}\n${e.stderr || ''}`;
  }
  if (spawnErr) {
    ok('settings 加密探针执行成功', false, stdout.slice(-800));
  } else {
    let out;
    try { out = JSON.parse(stdout); } catch { ok('探针输出可解析为 JSON', false, stdout.slice(-300)); }
    if (out) {
      ok('敏感 key 读回还原明文', out.pwdRead === 'SUPER-SECRET-123' && out.tokenRead === 'tok-abc-456', JSON.stringify({ p: out.pwdRead, t: out.tokenRead }));
      ok('原始落盘不含敏感明文', !String(out.pwdRaw).includes('SUPER-SECRET-123') && !String(out.tokenRaw).includes('tok-abc-456'), String(out.pwdRaw));
      ok('密文带 enc:v1: 前缀', out.pwdHasPrefix && String(out.tokenRaw).startsWith('enc:v1:') && String(out.ghRaw).startsWith('enc:v1:'));
      ok('非敏感 key 明文原样落盘且无前缀', out.urlRaw === 'https://example.com/hook' && !out.urlHasPrefix, String(out.urlRaw));
      ok('ApiKey 后缀命中加密', out.ghRead === 'ghp_zzz' && String(out.ghRaw).startsWith('enc:v1:'));
      ok('smtp.username 不被误判为敏感', out.userRead === 'user@example.com' && out.mUser === false);
      ok('getSettings() 全量解密', out.allPwd === 'SUPER-SECRET-123' && out.allUrl === 'https://example.com/hook');
      ok('getSettings(prefix) 前缀查询解密', out.smtpPwd === 'SUPER-SECRET-123');
      ok('敏感 key 写空值不加密', out.tokenClearedRaw === '' && out.tokenClearedRead === '');
      ok('密文损坏时返回 fallback 不抛异常', !out.corruptThrew && out.corruptRead === 'FALLBACK-X', String(out.corruptRead));
      ok('matcher 命中敏感后缀', out.mPwd && out.mSecret && out.mToken && out.mApiKey);
      ok('matcher 不误命中现有 key', !out.mUrl && !out.mPanel && !out.mUser);
      ok('不存在的 key 返回 fallback', out.missing === 'fb');
    }
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

/* ---------- 单元：scrub 敏感字段脱敏 ---------- */
async function unitScrub() {
  section('单元：scrub 敏感字段脱敏');
  // scrub.js 无外部依赖，可直接在进程内 import
  const scrub = await import('../panel/src/lib/scrub.js');
  const { scrubSecrets, maskSecrets, maskStringSecrets, SECRET_KEYS } = scrub;
  ok('SECRET_KEYS 包含核心敏感字段', ['password', 'token', 'secret', 'keyPem', 'certPem', 'credentials'].every((k) => SECRET_KEYS.has(k)));
  const s1 = scrubSecrets({ password: 'x', a: 1, nested: { token: 'y', b: 2 } });
  ok('scrubSecrets 移除顶层与嵌套敏感字段', !('password' in s1) && !('token' in s1.nested) && s1.a === 1 && s1.nested.b === 2, JSON.stringify(s1));
  const s2 = scrubSecrets([{ password: 'x' }, { ok: true }]);
  ok('scrubSecrets 处理数组', Array.isArray(s2) && !('password' in s2[0]) && s2[1].ok === true, JSON.stringify(s2));
  const m1 = maskSecrets({ password: 'x', a: 1, nested: { token: 'y' } });
  ok('maskSecrets 保留 key 并掩码值', m1.password === '***' && m1.a === 1 && m1.nested.token === '***', JSON.stringify(m1));
  ok('maskStringSecrets 遮蔽 password=value', maskStringSecrets('got password=hunter2') === 'got password=***', maskStringSecrets('got password=hunter2'));
  ok('maskStringSecrets 遮蔽多处 token', maskStringSecrets('a token=abc b token=def') === 'a token=*** b token=***', maskStringSecrets('a token=abc b token=def'));
  ok('maskStringSecrets 遮蔽带引号值', maskStringSecrets('password="s3cr3t"') === 'password="***"', maskStringSecrets('password="s3cr3t"'));
  ok('maskStringSecrets 不误伤 secrets 复数', maskStringSecrets('no secrets here') === 'no secrets here');
  ok('maskStringSecrets 非字符串原样返回', maskStringSecrets(123) === 123);
}

/* ---------- 单元：logger 输出脱敏 ---------- */
async function unitLoggerScrub() {
  section('单元：logger 输出脱敏');
  // 子进程隔离：logger 写文件到 XFMP_LOG_DIR，结果写 out.json 避免 dev 控制台输出污染 stdout
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xfm-logscrub-'));
  const probe = path.join(dir, 'probe.mjs');
  const probeSrc = `import { createLogger } from '${REPO}/panel/src/lib/logger.js';
import fs from 'node:fs';
import path from 'node:path';
const log = createLogger('probe');
log.info('login attempt password=hunter2 token=abc-def', { user: 'admin', password: 'plain-x', nested: { token: 'plain-y' }, site: { name: 's1' } });
await new Promise((r) => setTimeout(r, 200));
const file = path.join(process.env.XFMP_LOG_DIR, 'panel.log');
const content = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
fs.writeFileSync(path.join('${dir}', 'out.json'), JSON.stringify({ content }));
`;
  fs.writeFileSync(probe, probeSrc);
  const env = {
    ...process.env,
    XFMP_ENV: 'dev',
    XFMP_DATA_DIR: dir,
    XFMP_LOG_DIR: path.join(dir, 'logs'),
  };
  let spawnErr = null;
  try {
    execFileSync('node', [probe], { cwd: REPO, env, encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    spawnErr = e;
  }
  let content = '';
  try { content = JSON.parse(fs.readFileSync(path.join(dir, 'out.json'), 'utf8')).content; } catch { /* ignore */ }
  if (spawnErr || !content) {
    ok('logger 脱敏探针执行成功', false, spawnErr ? String(spawnErr.stderr || spawnErr.message).slice(-600) : '无日志输出');
  } else {
    ok('日志落盘行不含明文密码', !content.includes('hunter2') && !content.includes('plain-x'), content.slice(-300));
    ok('日志落盘行不含明文 token', !content.includes('abc-def') && !content.includes('plain-y'), content.slice(-300));
    ok('日志保留非敏感字段', content.includes('admin') && content.includes('s1'), content.slice(-300));
    ok('敏感 key 保留但值被掩码', content.includes('password') && content.includes('token') && content.includes('***'), content.slice(-300));
    ok('消息串 key=value 被遮蔽', content.includes('password=***') && content.includes('token=***'), content.slice(-300));
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

/* ---------- 单元：agent 调用重试与断连自愈 ---------- */
async function unitAgentRetry() {
  section('单元：agent 调用重试与断连自愈');
  // 子进程：起一个假 unix socket agent，按连接序号决定掐断或响应，验证重试策略。
  // 真实 agent 进程的断连自愈时序在沙箱不可达（BLOCKED），此处只验证重试逻辑本身。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xfm-agentretry-'));
  const probe = path.join(dir, 'probe.mjs');
  const probeSrc = `import net from 'node:net';
import fs from 'node:fs';
import { callAgent } from '${REPO}/panel/src/services/agent.js';

const sockPath = process.env.XFMP_AGENT_SOCKET;
try { fs.unlinkSync(sockPath); } catch {}

const READ_OPS = new Set(['system.ping', 'system.info']);
let connCount = 0;
let failFirstN = 0;
let failAll = false;

const server = net.createServer(function (socket) {
  connCount++;
  const myIdx = connCount;
  let buf = '';
  socket.on('data', function (d) {
    buf += d.toString();
    const nl = buf.indexOf('\\n');
    if (nl === -1) return;
    let req;
    try { req = JSON.parse(buf.slice(0, nl)); } catch { socket.destroy(); return; }
    const isRead = READ_OPS.has(req.op);
    if (failAll || myIdx <= failFirstN || !isRead) { socket.destroy(); return; }
    socket.write(JSON.stringify({ type: 'ready' }) + '\\n');
    socket.write(JSON.stringify({ type: 'result', data: { ok: true, op: req.op, conn: myIdx } }) + '\\n');
  });
  socket.on('error', function () {});
});

await new Promise(function (resolve) { server.listen(sockPath, resolve); });

const out = {};

// 1) 幂等读：前 2 次连接被掐断，第 3 次成功 → 应重试并成功，共 3 次连接
failFirstN = 2; failAll = false;
const before1 = connCount;
try {
  const data = await callAgent('system.info', {}, { timeoutMs: 3000 });
  out.readRetry = { ok: true, data: data, connDelta: connCount - before1 };
} catch (e) {
  out.readRetry = { ok: false, code: e && e.code, connDelta: connCount - before1 };
}

// 2) 写操作：不重试 → 仅建立 1 次连接即抛 AGENT_UNAVAILABLE
failFirstN = 0; failAll = false;
const before2 = connCount;
try {
  await callAgent('site.apply', {}, { timeoutMs: 3000 });
  out.writeNoRetry = { threw: false, connDelta: connCount - before2 };
} catch (e) {
  out.writeNoRetry = { threw: true, code: e && e.code, connDelta: connCount - before2 };
}

// 3) 幂等读持续失败 → 重试耗尽（3 次）后抛 AGENT_UNAVAILABLE
failFirstN = 0; failAll = true;
const before3 = connCount;
try {
  await callAgent('system.ping', {}, { timeoutMs: 3000 });
  out.readExhaust = { threw: false, connDelta: connCount - before3 };
} catch (e) {
  out.readExhaust = { threw: true, code: e && e.code, connDelta: connCount - before3 };
}

fs.writeFileSync('${dir}/out.json', JSON.stringify(out));
server.close();
process.exit(0);
`;
  fs.writeFileSync(probe, probeSrc);
  const env = {
    ...process.env,
    XFMP_ENV: 'prod',
    XFMP_DATA_DIR: dir,
    XFMP_AGENT_MODE: 'unix',
    XFMP_AGENT_SOCKET: path.join(dir, 'agent.sock'),
    XFMP_AGENT_SECRET: 'test-secret-value',
    XFMP_AGENT_RETRY: '2',
    XFMP_AGENT_RETRY_BASE_MS: '50',
  };
  let spawnErr = null;
  try {
    execFileSync('node', [probe], { cwd: REPO, env, encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    spawnErr = e;
  }
  let out = null;
  try { out = JSON.parse(fs.readFileSync(path.join(dir, 'out.json'), 'utf8')); } catch { /* ignore */ }
  if (spawnErr || !out) {
    ok('agent 重试探针执行成功', false, spawnErr ? String(spawnErr.stderr || spawnErr.message).slice(-700) : '无输出');
  } else {
    ok('幂等读瞬时失败后重试成功（3 次连接）', out.readRetry && out.readRetry.ok && out.readRetry.connDelta === 3, JSON.stringify(out.readRetry));
    ok('写操作不重试（仅 1 次连接，抛 AGENT_UNAVAILABLE）', out.writeNoRetry && out.writeNoRetry.threw && out.writeNoRetry.code === 'AGENT_UNAVAILABLE' && out.writeNoRetry.connDelta === 1, JSON.stringify(out.writeNoRetry));
    ok('幂等读持续失败时重试耗尽后抛错（3 次连接）', out.readExhaust && out.readExhaust.threw && out.readExhaust.code === 'AGENT_UNAVAILABLE' && out.readExhaust.connDelta === 3, JSON.stringify(out.readExhaust));
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

/* ---------- 单元：失败任务手动重试 ---------- */
async function unitTaskRetry() {
  section('单元：失败任务手动重试');
  // 子进程：起任务引擎，注册一个先失败后成功的 handler，验证：
  //   失败后秘密加密保留 → retry 生成新 queued 任务并复用秘密 → 执行成功；
  //   无秘密任务 retry secretsReused=false；状态守卫与 404。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xfm-taskretry-'));
  const probe = path.join(dir, 'probe.mjs');
  const probeSrc = `import fs from 'node:fs';
import { openDatabase, getDb } from '${REPO}/panel/src/db/index.js';
import * as tasks from '${REPO}/panel/src/services/tasks.js';
import { handlers } from '${REPO}/panel/src/services/handlers.js';
import { decryptSecret } from '${REPO}/panel/src/lib/secret-store.js';

const out = {};
const observed = {};
let shouldFail = true;

handlers['test.fail'] = async function (ctx) {
  observed[ctx.task.id] = { token: ctx.task.payload.token, note: ctx.task.payload.note };
  if (shouldFail) throw new Error('intentional-failure');
  return { ok: true, token: ctx.task.payload.token };
};

function waitFor(fn, timeoutMs) {
  const start = Date.now();
  return new Promise(function (resolve) {
    (function poll() {
      const v = fn();
      if (v) return resolve(v);
      if (Date.now() - start > timeoutMs) return resolve(null);
      setTimeout(poll, 15);
    })();
  });
}

openDatabase();
tasks.startWorker();

const SECRET = 'SECRET-RETRY-' + Date.now().toString(36);

// 1) 带秘密的任务先失败 → 秘密应保留在 task_secrets（失败路径不清除）
shouldFail = true;
const t1 = tasks.createTask({ type: 'test.fail', title: 'failing-with-secret', payload: { token: SECRET, note: 'keep-me' } });
out.t1Id = t1.id;
const f1 = await waitFor(function () {
  const t = tasks.getTask(t1.id);
  return t && t.status === 'failed' ? t : null;
}, 3000);
out.t1Failed = !!f1;
out.t1Error = f1 ? f1.error : null;
const secRow1 = getDb().get('SELECT data FROM task_secrets WHERE task_id = ?', [t1.id]);
out.secretRetainedAfterFailure = !!secRow1;
if (secRow1) {
  try { out.secretRetainedValue = JSON.parse(decryptSecret(secRow1.data)).token; }
  catch (e) { out.secretRetainedValue = 'DECRYPT_ERR:' + e.message; }
}
out.t1ObservedToken = observed[t1.id] ? observed[t1.id].token : null;

// 2) 重试：生成新的 queued 任务，复用秘密，执行成功
shouldFail = false;
const retried = tasks.retryTask(t1.id, { username: 'probe' });
out.retryNewId = retried.id;
out.retryIsNewTask = retried.id !== t1.id;
out.retryInitialStatus = retried.status;
out.retrySecretsReused = retried.secretsReused;
out.retryRetriedFrom = retried.retriedFrom;
const r1 = await waitFor(function () {
  const t = tasks.getTask(retried.id);
  return t && (t.status === 'success' || t.status === 'failed') ? t : null;
}, 3000);
out.retryFinalStatus = r1 ? r1.status : null;
out.retryObservedToken = observed[retried.id] ? observed[retried.id].token : null;
out.retryObservedNote = observed[retried.id] ? observed[retried.id].note : null;
out.originalSecretCleared = !getDb().get('SELECT data FROM task_secrets WHERE task_id = ?', [t1.id]);

// 3) 无秘密任务失败后重试：secretsReused=false，仍可成功
shouldFail = true;
const t3 = tasks.createTask({ type: 'test.fail', title: 'failing-no-secret', payload: { note: 'plain-note' } });
await waitFor(function () {
  const t = tasks.getTask(t3.id);
  return t && t.status === 'failed' ? t : null;
}, 3000);
shouldFail = false;
const retried2 = tasks.retryTask(t3.id, { username: 'probe' });
out.retryNoSecretSecretsReused = retried2.secretsReused;
const r2 = await waitFor(function () {
  const t = tasks.getTask(retried2.id);
  return t && (t.status === 'success' || t.status === 'failed') ? t : null;
}, 3000);
out.retryNoSecretFinalStatus = r2 ? r2.status : null;
out.retryNoSecretObservedNote = observed[retried2.id] ? observed[retried2.id].note : null;

// 4) 状态守卫：成功的任务不能重试（CONFLICT）；不存在的任务返回 NOT_FOUND
try { tasks.retryTask(retried.id, { username: 'probe' }); out.rejectSuccess = 'NO_THROW'; }
catch (e) { out.rejectSuccess = e.code || e.message; }
try { tasks.retryTask('does-not-exist', { username: 'probe' }); out.rejectMissing = 'NO_THROW'; }
catch (e) { out.rejectMissing = e.code || e.message; }

fs.writeFileSync('${dir}/out.json', JSON.stringify(out));
tasks.stopWorker();
try { getDb().close(); } catch (e) {}
process.exit(0);
`;
  fs.writeFileSync(probe, probeSrc);
  const env = {
    ...process.env,
    XFMP_ENV: 'prod',
    XFMP_DATA_DIR: dir,
    XFMP_DB: path.join(dir, 'test.db'),
    XFMP_TASK_POLL_MS: '25',
    XFMP_TASK_CONCURRENCY: '1',
    XFMP_SECRET_KEY: 'd'.repeat(64),
    XFMP_AGENT_MODE: 'stub',
  };
  let spawnErr = null;
  try {
    execFileSync('node', [probe], { cwd: REPO, env, encoding: 'utf8', timeout: 25000, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) { spawnErr = e; }
  let out = null;
  try { out = JSON.parse(fs.readFileSync(path.join(dir, 'out.json'), 'utf8')); } catch { /* ignore */ }
  if (spawnErr || !out) {
    ok('任务重试探针执行成功', false, spawnErr ? String(spawnErr.stderr || spawnErr.message).slice(-800) : '无输出');
  } else {
    ok('带秘密的任务失败后标记 failed', out.t1Failed === true, out.t1Error);
    ok('失败后秘密仍加密保留在 task_secrets 且可解密',
      out.secretRetainedAfterFailure === true && out.secretRetainedValue === out.t1ObservedToken
        && typeof out.t1ObservedToken === 'string' && out.t1ObservedToken.startsWith('SECRET-RETRY-'),
      JSON.stringify({ retained: out.secretRetainedAfterFailure, val: out.secretRetainedValue, obs: out.t1ObservedToken }));
    ok('重试生成新任务且初始状态为 queued',
      out.retryIsNewTask === true && out.retryInitialStatus === 'queued'
        && out.retryRetriedFrom === out.t1Id && out.retryNewId !== out.t1Id,
      JSON.stringify({ retryNewId: out.retryNewId, retryInitialStatus: out.retryInitialStatus, retriedFrom: out.retryRetriedFrom, t1Id: out.t1Id }));
    ok('重试复用秘密并成功执行（handler 观测到同一 token）',
      out.retryFinalStatus === 'success' && out.retrySecretsReused === true
        && out.retryObservedToken === out.t1ObservedToken && out.retryObservedNote === 'keep-me',
      JSON.stringify({ final: out.retryFinalStatus, reused: out.retrySecretsReused, obsToken: out.retryObservedToken, obsNote: out.retryObservedNote }));
    ok('重试后原任务秘密行已迁移清除', out.originalSecretCleared === true, String(out.originalSecretCleared));
    ok('无秘密任务重试 secretsReused=false 且可成功',
      out.retryNoSecretSecretsReused === false && out.retryNoSecretFinalStatus === 'success'
        && out.retryNoSecretObservedNote === 'plain-note',
      JSON.stringify({ reused: out.retryNoSecretSecretsReused, final: out.retryNoSecretFinalStatus, note: out.retryNoSecretObservedNote }));
    ok('成功任务不可重试（CONFLICT）', out.rejectSuccess === 'CONFLICT', String(out.rejectSuccess));
    ok('不存在任务重试返回 NOT_FOUND', out.rejectMissing === 'NOT_FOUND', String(out.rejectMissing));
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

/* ---------- 单元：任务队列积压指标与降级 ---------- */
async function unitTaskQueueMetrics() {
  section('单元：任务队列积压指标与降级');
  // 子进程：concurrency=0 让任务一直排队，造积压断言 taskStats/taskHealth，
  // 并把降级阈值调到 2 以验证 degraded 标记。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xfm-queue-'));
  const probe = path.join(dir, 'probe.mjs');
  const probeSrc = `import fs from 'node:fs';
import { openDatabase, getDb } from '${REPO}/panel/src/db/index.js';
import * as tasks from '${REPO}/panel/src/services/tasks.js';
import { handlers } from '${REPO}/panel/src/services/handlers.js';

const out = {};
handlers['test.noop'] = async function () { return { ok: true }; };
const sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };

openDatabase();
tasks.startWorker();

out.initial = tasks.taskStats();
tasks.createTask({ type: 'test.noop', title: 'q1' });
tasks.createTask({ type: 'test.noop', title: 'q2' });
await sleep(50);
out.stats = tasks.taskStats();
out.health = tasks.taskHealth();
await sleep(1100);
out.statsAfterWait = tasks.taskStats();
out.pure = {
  zero: tasks.taskQueueDegraded({ queued: 0, oldestQueuedSec: 0 }),
  age: tasks.taskQueueDegraded({ queued: 0, oldestQueuedSec: 999 }),
  count: tasks.taskQueueDegraded({ queued: 5, oldestQueuedSec: 0 }),
};

fs.writeFileSync('${dir}/out.json', JSON.stringify(out));
tasks.stopWorker();
try { getDb().close(); } catch (e) {}
process.exit(0);
`;
  fs.writeFileSync(probe, probeSrc);
  const env = {
    ...process.env,
    XFMP_ENV: 'prod',
    XFMP_DATA_DIR: dir,
    XFMP_DB: path.join(dir, 'test.db'),
    XFMP_TASK_POLL_MS: '25',
    XFMP_TASK_CONCURRENCY: '0',
    XFMP_TASK_QUEUE_DEGRADED_QUEUED: '2',
    XFMP_TASK_QUEUE_DEGRADED_AGE_SEC: '300',
    XFMP_SECRET_KEY: 'e'.repeat(64),
    XFMP_AGENT_MODE: 'stub',
  };
  let spawnErr = null;
  try {
    execFileSync('node', [probe], { cwd: REPO, env, encoding: 'utf8', timeout: 25000, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) { spawnErr = e; }
  let out = null;
  try { out = JSON.parse(fs.readFileSync(path.join(dir, 'out.json'), 'utf8')); } catch { /* ignore */ }
  if (spawnErr || !out) {
    ok('队列指标探针执行成功', false, spawnErr ? String(spawnErr.stderr || spawnErr.message).slice(-800) : '无输出');
  } else {
    ok('无任务时 taskStats 全零且 oldestQueuedSec=0',
      out.initial.queued === 0 && out.initial.running === 0 && out.initial.oldestQueuedSec === 0,
      JSON.stringify(out.initial));
    ok('造 2 个排队任务后 queued=2、running=0',
      out.stats.queued === 2 && out.stats.running === 0, JSON.stringify(out.stats));
    ok('taskStats 暴露数值型 oldestQueuedSec',
      typeof out.stats.oldestQueuedSec === 'number' && out.stats.oldestQueuedSec >= 0,
      String(out.stats.oldestQueuedSec));
    ok('达阈值时 taskHealth.degraded=true 且带 reason',
      out.health.degraded === true && typeof out.health.degradedReason === 'string'
        && out.health.degradedReason.length > 0 && out.health.queued === 2,
      JSON.stringify(out.health));
    ok('等待 1.1s 后 oldestQueuedSec 增长到 >=1',
      out.statsAfterWait.oldestQueuedSec >= 1, String(out.statsAfterWait.oldestQueuedSec));
    ok('taskQueueDegraded 纯函数：零负载为 false', out.pure.zero === false, String(out.pure.zero));
    ok('taskQueueDegraded 纯函数：年龄超阈值为 true', out.pure.age === true, String(out.pure.age));
    ok('taskQueueDegraded 纯函数：数量超阈值为 true', out.pure.count === true, String(out.pure.count));
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

/* ---------- 单元：前端 esc() 转义原语 ---------- */
function unitEsc() {
  section('单元：前端 esc() 转义原语');
  ok('esc(undefined) 为空串', esc(undefined) === '', JSON.stringify(esc(undefined)));
  ok('esc(null) 为空串', esc(null) === '', JSON.stringify(esc(null)));
  ok('esc 数字原样返回字符串', typeof esc(123) === 'string' && esc(123) === '123', esc(123));
  ok('esc 转义 & 为 &amp;', esc('&') === '&amp;', esc('&'));
  ok('esc 转义 " 为 &quot;', esc('"') === '&quot;', esc('"'));
  ok("esc 转义 ' 为 &#39;", esc("'") === '&#39;', esc("'"));
  const payload = '<img src=x onerror=alert(1)>';
  const out = esc(payload);
  ok('esc 标签载荷不含原始 < 或 >', !out.includes('<') && !out.includes('>'), out);
  ok('esc 混合载荷：& < > " \' 全部实体化',
    out === '&lt;img src=x onerror=alert(1)&gt;', out);
}

/* ---------- 单元：审计日志保留期清理（settings 覆盖） ---------- */
async function unitAuditCleanup() {
  section('单元：审计日志保留期清理（settings 覆盖）');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xfm-audit-'));
  const probe = path.join(dir, 'probe.mjs');
  const probeSrc = `
import { getDb } from '${REPO}/panel/src/db/index.js';
import { cleanupAuditLogs } from '${REPO}/panel/src/services/audit.js';
import fs from 'node:fs';

const out = {};
const db = getDb().db;
const oldAt = new Date(Date.now() - 10 * 86400 * 1000).toISOString();
const nowAt = new Date().toISOString();
const ins = db.prepare('INSERT INTO audit_logs (at, action, actor_name, result) VALUES (?, ?, ?, ?)');
ins.run(oldAt, 'test.old', 'probe', 'success');
ins.run(nowAt, 'test.recent', 'probe', 'success');

out.countBefore = db.prepare('SELECT COUNT(*) AS c FROM audit_logs').get().c;
// 默认保留 180 天：10 天前的记录应保留
cleanupAuditLogs();
out.countAfterDefault = db.prepare('SELECT COUNT(*) AS c FROM audit_logs').get().c;
out.oldKeptByDefault = Boolean(db.prepare('SELECT 1 AS x FROM audit_logs WHERE action = ?').get('test.old'));

// settings 覆盖为 1 天：10 天前的应被清理，最近的保留
db.prepare("INSERT INTO settings (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run('ops.auditRetentionDays', '1', nowAt);
cleanupAuditLogs();
out.oldDeletedAfterSetting = !db.prepare('SELECT 1 AS x FROM audit_logs WHERE action = ?').get('test.old');
out.recentKeptAfterSetting = Boolean(db.prepare('SELECT 1 AS x FROM audit_logs WHERE action = ?').get('test.recent'));

fs.writeFileSync(process.env.OUT, JSON.stringify(out));
process.exit(0);
`;
  fs.writeFileSync(probe, probeSrc);
  const env = {
    ...process.env,
    XFMP_ENV: 'prod',
    XFMP_DATA_DIR: dir,
    XFMP_DB: path.join(dir, 'test.db'),
    XFMP_SECRET_KEY: 'd'.repeat(64),
    XFMP_AGENT_MODE: 'stub',
    OUT: path.join(dir, 'out.json'),
  };
  let spawnErr = null;
  try {
    execFileSync('node', [probe], { cwd: REPO, env, encoding: 'utf8', timeout: 25000, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) { spawnErr = e; }
  let out = null;
  try { out = JSON.parse(fs.readFileSync(path.join(dir, 'out.json'), 'utf8')); } catch { /* ignore */ }
  if (spawnErr || !out) {
    ok('审计清理探针执行成功', false, spawnErr ? String(spawnErr.stderr || spawnErr.message).slice(-800) : '无输出');
  } else {
    ok('探针预置 2 条审计记录', out.countBefore === 2, String(out.countBefore));
    ok('默认保留 180 天：10 天前记录被保留', out.oldKeptByDefault === true, JSON.stringify(out));
    ok('覆盖保留期为 1 天后：旧记录被清理', out.oldDeletedAfterSetting === true, JSON.stringify(out));
    ok('覆盖保留期为 1 天后：最近记录仍保留', out.recentKeptAfterSetting === true, JSON.stringify(out));
  }
  fs.rmSync(dir, { recursive: true, force: true });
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

/* ---------- 集成：会话并发上限与绝对存活期 ---------- */
async function integrationSessionLimits() {
  section('集成：会话并发上限与绝对存活期');
  const ADMIN = 'Regress2026!';
  const panel = await startPanel();
  try {
    const api = makeApi(panel.base);
    // 先 DB 直插把并发上限设为 2，避免登录循环依赖
    const db = new DatabaseSync(panel.dbPath);
    db.exec('PRAGMA busy_timeout=5000');
    db.prepare(
      `INSERT INTO settings (key, value, updated_at) VALUES ('security.maxSessionsPerUser', '2', ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    ).run(new Date().toISOString());

    // 同一 admin 连续登录 3 次，保存各次 cookie
    const cookies = [];
    for (let i = 0; i < 3; i++) {
      const r = await api.login('admin', ADMIN);
      ok(`第 ${i + 1} 次登录成功`, r.status === 200, r.status);
      cookies.push(api.cookie());
    }

    // 并发上限=2：最旧会话（第 1 次）应被撤销
    api.useCookie(cookies[0]);
    const me1 = await api('/api/v1/auth/me');
    ok('并发上限=2 时最旧会话被踢（401）', me1.status === 401, me1.status);

    // 最新会话（第 3 次）仍有效
    api.useCookie(cookies[2]);
    const me3 = await api('/api/v1/auth/me');
    ok('最新会话仍有效（200）', me3.status === 200, me3.status);

    // 绝对存活期：把第 3 次会话 created_at 改到 8 天前（> 默认 7 天上限），expires 保持未来
    const token3 = cookies[2].split('=')[1];
    const oldCreated = new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString();
    db.prepare('UPDATE sessions SET created_at = ? WHERE id = ?').run(oldCreated, sha256(token3));
    const me3old = await api('/api/v1/auth/me');
    ok('超过绝对存活期后即使活跃也失效（401）', me3old.status === 401, me3old.status);

    // 对照：第 2 次会话未动，仍有效
    api.useCookie(cookies[1]);
    const me2 = await api('/api/v1/auth/me');
    ok('对照会话仍有效（200）', me2.status === 200, me2.status);

    db.close();
  } finally {
    await stopPanel(panel);
  }
}

/* ---------- 集成：改密与禁用撤销会话（行为固化） ---------- */
async function integrationSessionRevoke() {
  section('集成：改密与禁用撤销会话');
  const ADMIN = 'Regress2026!';
  const panel = await startPanel();
  try {
    // 设备 A、B 各登录 admin
    const apiA = makeApi(panel.base);
    const lA = await apiA.login('admin', ADMIN);
    ok('设备 A 登录成功', lA.status === 200, lA.status);
    apiA.csrf(lA.json?.data?.csrfToken);
    const apiB = makeApi(panel.base);
    await apiB.login('admin', ADMIN);

    // A 改密：应踢掉 B，保留 A 当前会话
    const chg = await apiA('/api/v1/auth/password', {
      method: 'POST', body: { oldPassword: ADMIN, newPassword: 'NewPass2026!' },
    });
    ok('改密成功', chg.status === 200, chg.status);
    const meB = await apiB('/api/v1/auth/me');
    ok('改密后其它设备会话失效（401）', meB.status === 401, meB.status);
    const meA = await apiA('/api/v1/auth/me');
    ok('改密后当前会话保留（200）', meA.status === 200, meA.status);

    // admin 创建普通用户 userx，userx 登录
    const cu = await apiA('/api/v1/users', {
      method: 'POST', body: { username: 'userx', password: 'UserPass2026!', role: 'operator' },
    });
    ok('创建普通用户成功', cu.status === 201, cu.status);
    const userId = cu.json?.data?.id;
    const apiX = makeApi(panel.base);
    const lX = await apiX.login('userx', 'UserPass2026!');
    ok('userx 登录成功', lX.status === 200, lX.status);

    // admin 禁用 userx → 踢其所有会话
    const dis = await apiA(`/api/v1/users/${userId}`, { method: 'PATCH', body: { status: 'disabled' } });
    ok('禁用用户成功', dis.status === 200, dis.status);
    const meX = await apiX('/api/v1/auth/me');
    ok('禁用后用户会话失效（401）', meX.status === 401, meX.status);
  } finally {
    await stopPanel(panel);
  }
}

async function main() {
  unitFsSafe();
  await unitExec();
  await unitTaskTimeout();
  await unitSecretStore();
  await unitSettingsEncryption();
  await unitScrub();
  await unitLoggerScrub();
  await unitAgentRetry();
  await unitTaskRetry();
  await unitTaskQueueMetrics();
  unitEsc();
  await unitAuditCleanup();
  await integration();
  await integrationRestart();
  await integrationSessionLimits();
  await integrationSessionRevoke();
  console.log(`\n回归结果：${passed} 通过 / ${failed} 失败\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error('\n回归测试异常中断：', err?.stack || err?.message || err);
  process.exit(1);
});
