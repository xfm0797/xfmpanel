/**
 * 命令执行器：只接受 argv 数组，永不经过 shell。
 *
 * 所有系统命令都在 agent 内部以固定参数形式调用，面板无法注入任意命令。
 *
 * 安全与资源约束：
 *  - 每个子进程以独立进程组启动，超时/取消时连子孙进程一起终止，避免孤儿进程；
 *  - stdout/stderr 只保留尾部固定大小，防止长输出撑爆内存；
 *  - 支持 AbortSignal 取消，agent 连接级信号通过 AsyncLocalStorage 自动注入。
 */

import { spawn } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { accessSync, constants as fsConstants } from 'node:fs';

const DEFAULT_TIMEOUT = 10 * 60 * 1000;
const MAX_OUTPUT = 1024 * 1024; // 每个流最多保留尾部 1 MiB
const MAX_LINE = 64 * 1024;     // onLine 单行缓冲上限，防止无换行输出无限增长

// 由 agent 连接级注入的取消信号：所有 run 调用自动继承，无需逐个传参
export const execSignalStore = new AsyncLocalStorage();

export class ExecError extends Error {
  constructor(cmd, args, code, stderr, stdout, execCode = 'EXEC_FAILED') {
    super(`${cmd} 执行失败（exit=${code}）：${(stderr || stdout || '').trim().slice(-800)}`);
    this.name = 'ExecError';
    this.code = execCode;
    this.exitCode = code;
    this.stderr = stderr;
    this.stdout = stdout;
    this.cmd = cmd;
    this.args = args;
  }
}

/** 仅保留 buf 尾部 max 字节，避免全量累积 */
function appendTail(buf, chunk, max) {
  const next = buf.length >= max ? buf + chunk : buf + chunk;
  return next.length > max ? next.slice(next.length - max) : next;
}

/**
 * @param {string} cmd
 * @param {string[]} args
 * @param {{timeout?:number, onLine?:(line:string, stream:'stdout'|'stderr')=>void, env?:object, cwd?:string, allowFailure?:boolean, input?:string, signal?:AbortSignal}} opts
 */
export function run(cmd, args = [], opts = {}) {
  const {
    timeout = DEFAULT_TIMEOUT, onLine, env, cwd, allowFailure = false, input,
    signal: optSignal,
  } = opts;
  // 显式传入的 signal 优先，否则继承 agent 连接级信号
  const signal = optSignal ?? execSignalStore.getStore();

  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, {
      cwd,
      env: { ...process.env, ...(env || {}), DEBIAN_FRONTEND: 'noninteractive' },
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true, // 独立进程组，超时/取消时可一次性终止整个进程树
    });

    let stdout = '';
    let stderr = '';
    let timer = null;
    let aborted = false;

    const killGroup = () => {
      if (!child.pid) return;
      try { process.kill(-child.pid, 'SIGKILL'); } catch { /* 进程组已退出 */ }
    };

    if (timeout > 0) {
      timer = setTimeout(() => { aborted = true; killGroup(); }, timeout);
    }
    if (signal) {
      if (signal.aborted) { aborted = true; killGroup(); }
      else signal.addEventListener('abort', () => { aborted = true; killGroup(); }, { once: true });
    }

    const wire = (stream, tag) => {
      let buf = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        if (tag === 'stdout') stdout = appendTail(stdout, chunk, MAX_OUTPUT);
        else stderr = appendTail(stderr, chunk, MAX_OUTPUT);
        if (!onLine) return;
        buf += chunk;
        let idx = buf.indexOf('\n');
        while (idx >= 0) {
          const line = buf.slice(0, idx).trimEnd();
          buf = buf.slice(idx + 1);
          if (line) onLine(line, tag);
          idx = buf.indexOf('\n');
        }
        // 单行过长且无换行：强制切分刷新，避免 buf 无限增长
        while (buf.length > MAX_LINE) {
          onLine(buf.slice(0, MAX_LINE), tag);
          buf = buf.slice(MAX_LINE);
        }
      });
    };

    wire(child.stdout, 'stdout');
    wire(child.stderr, 'stderr');

    if (input) child.stdin.end(input);
    else child.stdin.end();

    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      reject(new ExecError(cmd, args, -1, err.message, ''));
    });

    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      if (aborted) {
        reject(new ExecError(cmd, args, code ?? null, stderr, stdout, 'EXEC_TIMEOUT'));
        return;
      }
      if (code === 0 || allowFailure) {
        resolve({ code, stdout, stderr });
      } else {
        reject(new ExecError(cmd, args, code, stderr, stdout));
      }
    });
  });
}

export async function runCapture(cmd, args = [], opts = {}) {
  const res = await run(cmd, args, { ...opts, allowFailure: true });
  return {
    code: res.code,
    stdout: res.stdout.trim(),
    stderr: res.stderr.trim(),
    ok: res.code === 0,
  };
}

/** 命令是否存在（遍历 PATH，不经过 shell） */
export function exists(bin) {
  const paths = (process.env.PATH || '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin').split(':');
  for (const p of paths) {
    try {
      accessSync(`${p}/${bin}`, fsConstants.X_OK);
      return `${p}/${bin}`;
    } catch { /* continue */ }
  }
  return null;
}
