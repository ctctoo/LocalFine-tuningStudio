import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Envelope } from '@ft/protocol';
import { FtError, PROTOCOL_VERSION, decodeWorkerLine } from '@ft/protocol';
import type { RuntimeProvider } from '../providers/types.js';
import type { EventBus } from '../events/bus.js';
import { createLogger } from '../logger.js';
import { killTree } from '../util/exec.js';
import { newId } from '../util/ids.js';

const log = createLogger('ipc');

export type WorkerState = 'stopped' | 'starting' | 'ready' | 'exited';

export interface WorkerStartOptions {
  provider: RuntimeProvider;
  pythonPath: string;
  workerDir: string;
  handshakeTimeoutMs?: number;
  taskId?: string | null;
  logPath?: string | null;
}

interface PendingRequest {
  id: string;
  resolve: (e: Envelope) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  expect: Set<string>;
}

/** 单 Worker 进程的监督者：负责生命周期、行协议、错误处理与孤儿清理。 */
export class WorkerSupervisor {
  private child: ChildProcess | null = null;
  private state: WorkerState = 'stopped';
  private buf = '';
  private readonly pending = new Map<string, PendingRequest>();
  private ready: Envelope | null = null;
  private logStream: fs.WriteStream | null = null;
  private provider: RuntimeProvider | null = null;

  constructor(private readonly bus: EventBus) {}

  getStatus(): { state: WorkerState; pid: number | null; ready: Envelope['payload'] | null } {
    return { state: this.state, pid: this.child?.pid ?? null, ready: this.ready?.payload ?? null };
  }

  async start(opts: WorkerStartOptions): Promise<Envelope> {
    if (this.state === 'ready' || this.state === 'starting') {
      throw new FtError('FT_E5003', `Worker 已处于 ${this.state} 状态`);
    }
    // WSL 下 workerDir 是 Linux 路径，必须用 posix 拼接，且不能用宿主 fs 判断存在性
    const entry =
      opts.provider.kind === 'wsl' ? path.posix.join(opts.workerDir, 'run_worker.py') : path.join(opts.workerDir, 'run_worker.py');
    const entryExists = opts.provider.kind === 'wsl' ? await opts.provider.exists(entry) : fs.existsSync(entry);
    if (!entryExists) {
      throw new FtError('FT_E5003', `找不到 Worker 入口: ${entry}`, '检查 worker 目录是否在运行时内可见');
    }
    this.provider = opts.provider;
    this.state = 'starting';
    this.buf = '';
    this.ready = null;

    if (opts.logPath) {
      fs.mkdirSync(path.dirname(opts.logPath), { recursive: true });
      this.logStream = fs.createWriteStream(opts.logPath, { flags: 'a' });
    }

    const args = [entry, '--protocol', String(PROTOCOL_VERSION)];
    const child = opts.provider.spawn({ command: opts.pythonPath, args });
    this.child = child;

    if (opts.logPath) {
      this.writeLog(`=== worker start ${new Date().toISOString()} pid=${child.pid} python=${opts.pythonPath} ===`);
    }

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => this.onStdout(chunk));
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      for (const line of chunk.split(/\r?\n/)) {
        if (!line.trim()) continue;
        this.writeLog(`[stderr] ${line}`);
        log.warn('worker stderr', { line: line.slice(0, 400) });
      }
    });

    child.on('error', (e: NodeJS.ErrnoException) => {
      log.error('worker spawn error', { code: e.code, message: e.message });
      this.failAllPending(new FtError('FT_E5003', `Worker 启动失败: ${e.message}`));
      this.state = 'exited';
      this.bus.emit('worker_exit', { code: null, reason: `spawn error: ${e.code ?? e.message}`, unexpected: true });
    });

    child.on('exit', (code, signal) => {
      const wasReady = this.state === 'ready';
      this.state = 'exited';
      this.child = null;
      this.writeLog(`=== worker exit code=${code} signal=${signal} ===`);
      this.logStream?.end();
      this.logStream = null;
      this.bus.emit('worker_exit', {
        code,
        signal,
        unexpected: wasReady && code !== 0,
        reason: code === 0 ? 'normal exit' : `exit code ${code}`,
      });
      this.failAllPending(new FtError('FT_E5003', `Worker 已退出（code=${code}）`));
      log.info('worker exited', { code, signal });
    });

    this.bus.emit('worker_started', { pid: child.pid ?? null, python: opts.pythonPath, provider: opts.provider.id });

    // 握手：必须等到 worker_ready 才允许下发命令
    const timeout = opts.handshakeTimeoutMs ?? 30_000;
    const readyEnvelope = await this.waitForReady(timeout);
    this.state = 'ready';
    return readyEnvelope;
  }

  private waitForReady(timeoutMs: number): Promise<Envelope> {
    return new Promise<Envelope>((resolve, reject) => {
      const started = Date.now();
      const tick = setInterval(() => {
        if (this.ready) {
          clearInterval(tick);
          resolve(this.ready);
          return;
        }
        if (this.state === 'exited') {
          clearInterval(tick);
          reject(new FtError('FT_E5003', 'Worker 在握手前退出'));
          return;
        }
        if (Date.now() - started > timeoutMs) {
          clearInterval(tick);
          this.stop(1_000).catch(() => {});
          reject(new FtError('FT_E5004', `Worker 握手超时（${timeoutMs}ms）`));
        }
      }, 100);
    });
  }

  private onStdout(chunk: string): void {
    this.buf += chunk;
    let idx = this.buf.indexOf('\n');
    while (idx >= 0) {
      const line = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 1);
      this.handleLine(line);
      idx = this.buf.indexOf('\n');
    }
    // 防御：无换行的超长输出不应无限增长
    if (this.buf.length > 2 * 1024 * 1024) {
      this.writeLog(`[warn] dropped oversized unterminated line (${this.buf.length} bytes)`);
      this.buf = '';
    }
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;

    const decoded = decodeWorkerLine(trimmed);
    if (!decoded.ok) {
      // 非协议行（第三方库 print 等）写日志但绝不进事件流
      this.writeLog(`[nonprot] ${truncate(trimmed, 2000)} (${decoded.reason})`);
      if (decoded.reason.startsWith('schema') || decoded.reason.startsWith('protocol')) {
        this.bus.emit('error', { code: 'FT-E5002', message: decoded.reason, detail: truncate(trimmed, 500) });
      }
      return;
    }

    const env = decoded.envelope;
    if (env.event === 'worker_ready') this.ready = env;

    const of = (env.payload as { of?: string } | undefined)?.of;
    if (of) {
      const p = this.pending.get(of);
      if (p) {
        this.pending.delete(of);
        clearTimeout(p.timer);
        p.resolve(env);
      }
    }

    // 转发到总线（带 task 关联）
    this.bus.emit(env.event, env.payload, env.task_id);

    for (const p of this.pending.values()) {
      if (p.expect.has(env.event) && !of) {
        this.pending.delete(p.id);
        clearTimeout(p.timer);
        p.resolve(env);
      }
    }
  }

  /** 下发命令并等待回执；超时抛 FT-E1002。 */
  request(command: string, payload: Record<string, unknown> = {}, opts: { timeoutMs?: number; expect?: string[] } = {}): Promise<Envelope> {
    if (this.state !== 'ready' || !this.child?.stdin?.writable) {
      return Promise.reject(new FtError('FT_E5003', `Worker 未就绪（当前 ${this.state}）`));
    }
    const id = newId('cmd');
    const timeoutMs = opts.timeoutMs ?? 60_000;
    const message = JSON.stringify({ type: 'command', id, command, payload }) + '\n';

    return new Promise<Envelope>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new FtError('FT_E1002', `命令 ${command} 超时（${timeoutMs}ms）`));
      }, timeoutMs);

      this.pending.set(id, { id, resolve, reject, timer, expect: new Set(opts.expect ?? []) });
      this.child?.stdin?.write(message, (err) => {
        if (err) {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(new FtError('FT_E5003', `写入 Worker 失败: ${err.message}`));
        }
      });
    });
  }

  async stop(graceMs = 10_000): Promise<void> {
    const child = this.child;
    if (!child) {
      this.state = 'stopped';
      return;
    }
    try {
      child.stdin?.write(JSON.stringify({ type: 'command', id: newId('cmd'), command: 'shutdown', payload: {} }) + '\n');
    } catch {
      /* 忽略写入失败，走强杀 */
    }

    const exited = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), graceMs);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve(true);
      });
    });

    if (!exited) {
      log.warn('worker graceful shutdown timed out, killing tree', { pid: child.pid });
      killTree(child.pid);
      await new Promise((r) => setTimeout(r, 500));
    }
    this.state = 'stopped';
    this.child = null;
  }

  private failAllPending(error: Error): void {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
  }

  private writeLog(line: string): void {
    try {
      this.logStream?.write(line.endsWith('\n') ? line : `${line}\n`);
    } catch {
      /* 日志写失败不影响主流程 */
    }
  }
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n)}…`;
}
