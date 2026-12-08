import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import os from 'node:os';

export interface ExecOptions {
  cwd?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  /** 允许非零退出码而不视为错误（默认 true，调用方自行判断 exitCode） */
  allowNonZero?: boolean;
  /** stdout/stderr 各自保留的最大字节数 */
  maxOutputBytes?: number;
  input?: string;
}

export interface ExecResult {
  command: string;
  args: string[];
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  /** spawn 本身失败（命令不存在等），与"命令执行失败"区分 */
  spawnError?: string;
  truncated: boolean;
}

const DEFAULT_TIMEOUT = 15_000;
const DEFAULT_MAX = 512 * 1024;

/**
 * 安全执行外部命令。
 * - 永远 `shell: false`，参数以数组传递 → 杜绝注入
 * - 强制超时，超时后杀进程树
 * - 区分 spawnError(ENOENT) 与 exitCode != 0
 */
export function execFile(command: string, args: string[] = [], opts: ExecOptions = {}): Promise<ExecResult> {
  const started = Date.now();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT;
  const maxBytes = opts.maxOutputBytes ?? DEFAULT_MAX;

  return new Promise<ExecResult>((resolve) => {
    let settled = false;
    let timedOut = false;
    let timer: NodeJS.Timeout | null = null;
    let truncated = false;
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let outLen = 0;
    let errLen = 0;

    const finish = (exitCode: number | null, spawnError?: string) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({
        command,
        args,
        exitCode,
        stdout: decodeCliBuffer(Buffer.concat(out)),
        stderr: decodeCliBuffer(Buffer.concat(err)),
        durationMs: Date.now() - started,
        timedOut,
        ...(spawnError ? { spawnError } : {}),
        truncated,
      });
    };

    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(command, args, {
        cwd: opts.cwd,
        env: { ...process.env, ...(opts.env ?? {}) },
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (e) {
      finish(null, (e as NodeJS.ErrnoException).code ?? 'SPAWN_FAILED');
      return;
    }

    timer = setTimeout(() => {
      timedOut = true;
      killTree(child.pid);
      // 兜底：2s 后仍未退出则直接 resolve，避免悬挂
      setTimeout(() => finish(null), 2000);
    }, timeoutMs);

    child.on('error', (e: NodeJS.ErrnoException) => {
      finish(null, e.code ?? 'SPAWN_ERROR');
    });

    child.stdout?.on('data', (chunk: Buffer) => {
      const remain = maxBytes - outLen;
      if (remain <= 0) {
        truncated = true;
        return;
      }
      if (chunk.length > remain) truncated = true;
      const slice = chunk.length > remain ? chunk.subarray(0, remain) : chunk;
      outLen += slice.length;
      out.push(slice);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      const remain = maxBytes - errLen;
      if (remain <= 0) {
        truncated = true;
        return;
      }
      if (chunk.length > remain) truncated = true;
      const slice = chunk.length > remain ? chunk.subarray(0, remain) : chunk;
      errLen += slice.length;
      err.push(slice);
    });

    if (opts.input !== undefined) {
      child.stdin.end(opts.input);
    } else {
      child.stdin.end();
    }

    child.on('close', (code) => finish(code));
  });
}

/** 强杀进程树（Windows 用 taskkill /T，POSIX 用进程组信号）。 */
export function killTree(pid: number | undefined, force = true): void {
  if (!pid) return;
  if (os.platform() === 'win32') {
    const args = ['/PID', String(pid), '/T'];
    if (force) args.push('/F');
    const child = spawn('taskkill', args, { shell: false, windowsHide: true, stdio: 'ignore' });
    child.on('error', () => {
      /* 进程可能已退出，忽略 */
    });
  } else {
    try {
      process.kill(-pid, force ? 'SIGKILL' : 'SIGTERM');
    } catch {
      try {
        process.kill(pid, force ? 'SIGKILL' : 'SIGTERM');
      } catch {
        /* 已退出 */
      }
    }
  }
}

export function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Windows 原生命令行工具（reg / wsl）输出编码不统一：wsl 为 UTF-16LE，
 * 中文系统 reg 为本地代码页。这里按 BOM 与启发式解码。
 */
export function decodeCliBuffer(buf: Buffer): string {
  if (buf.length === 0) return '';
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString('utf16le');
  }
  // 无 BOM 的 UTF-16LE（wsl.exe -l -v 就是这种）：
  // ASCII 字符在 UTF-16LE 下是 [char, 0x00]，所以**奇数位**才是 0。
  if (buf.length >= 4) {
    let zeroOdd = 0;
    let zeroEven = 0;
    const sample = Math.min(buf.length, 400);
    for (let i = 0; i < sample; i++) {
      if (buf[i] === 0x00) {
        if (i % 2 === 1) zeroOdd++;
        else zeroEven++;
      }
    }
    if (zeroOdd > sample / 4 && zeroOdd > zeroEven * 4) {
      return buf.toString('utf16le');
    }
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString('utf8');
  }
  const text = buf.toString('utf8');
  // 出现替换符说明不是 UTF-8（常见于中文 Windows 的 GBK 输出）
  if (text.includes('\uFFFD')) {
    try {
      return new TextDecoder('gbk').decode(buf);
    } catch {
      return text;
    }
  }
  return text;
}

export function tail(text: string, maxChars = 800): string {
  const t = text.trim();
  return t.length <= maxChars ? t : `…${t.slice(-maxChars)}`;
}
