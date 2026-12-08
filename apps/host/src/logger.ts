import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

type Level = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_ORDER: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const threshold: number = LEVEL_ORDER[(process.env.FT_LOG_LEVEL as Level) ?? 'info'] ?? 20;

/**
 * 日志同时写 stdout 与文件。
 *
 * 只写 stdout 的代价付过一次：Core 作为后台任务运行时，输出随进程一起消失，
 * 事后无法判断它是自己崩了还是被外部 TerminateProcess 杀掉（退出码 0x40010004）。
 * 落盘并记录退出事件后，两种情况可以区分：
 *   - 有 start、无 exit 记录 → 被外部强制终止（exit handler 根本没机会执行）
 *   - 有 start、有 exit 且带 code → 自身退出，code 说明原因
 */
const isTest = process.env.VITEST !== undefined || process.env.NODE_ENV === 'test';
const MAX_BYTES = 5 * 1024 * 1024;

function defaultLogFile(): string {
  const explicit = process.env.FT_LOG_FILE;
  if (explicit) return explicit;
  const dataDir = process.env.FT_DATA_DIR ?? path.join(os.homedir(), '.finetune-studio');
  return path.join(dataDir, 'logs', 'core.log');
}

let stream: fs.WriteStream | null = null;
let logFile = '';
let initFailed = false;

function rotateIfNeeded(file: string): void {
  try {
    if (fs.statSync(file).size > MAX_BYTES) fs.renameSync(file, `${file}.1`);
  } catch {
    // 文件不存在或不可读，无需轮转
  }
}

function ensureStream(): void {
  if (stream || initFailed || isTest) return;
  logFile = defaultLogFile();
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    rotateIfNeeded(logFile);
    stream = fs.createWriteStream(logFile, { flags: 'a' });
    stream.on('error', () => {
      stream = null;
      initFailed = true;
    });
  } catch {
    initFailed = true;
  }
}

function appendSync(line: string): void {
  if (isTest) return;
  try {
    const file = logFile || defaultLogFile();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${line}\n`, 'utf8');
  } catch {
    // 退出路径上不能再抛异常
  }
}

function serialize(level: Level, scope: string, msg: string, extra?: Record<string, unknown>): string {
  return JSON.stringify({ ts: new Date().toISOString(), level, scope, msg, ...(extra ?? {}) });
}

function emit(level: Level, scope: string, msg: string, extra?: Record<string, unknown>): void {
  if (LEVEL_ORDER[level] < threshold) return;
  const text = serialize(level, scope, msg, extra);
  if (level === 'error' || level === 'warn') console.error(text);
  else console.log(text);
  ensureStream();
  stream?.write(`${text}\n`);
}

export interface Logger {
  debug(msg: string, extra?: Record<string, unknown>): void;
  info(msg: string, extra?: Record<string, unknown>): void;
  warn(msg: string, extra?: Record<string, unknown>): void;
  error(msg: string, extra?: Record<string, unknown>): void;
  child(sub: string): Logger;
}

export function createLogger(scope: string): Logger {
  return {
    debug: (m, e) => emit('debug', scope, m, e),
    info: (m, e) => emit('info', scope, m, e),
    warn: (m, e) => emit('warn', scope, m, e),
    error: (m, e) => emit('error', scope, m, e),
    child: (sub) => createLogger(`${scope}:${sub}`),
  };
}

/** 当前日志文件（未启用文件日志时为空串），供诊断使用。 */
export function currentLogFile(): string {
  return logFile;
}

if (!isTest) {
  const pid = process.pid;
  const bootedAt = Date.now();
  const uptimeMs = (): number => Date.now() - bootedAt;

  process.on('exit', (code) => {
    appendSync(
      serialize('info', 'core', 'process exit', {
        code,
        pid,
        uptimeMs: uptimeMs(),
        note: code === 0 ? 'graceful' : 'non-zero exit',
      }),
    );
  });

  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(sig, () => {
      appendSync(serialize('warn', 'core', `signal ${sig}`, { pid, uptimeMs: uptimeMs() }));
    });
  }

  // 心跳：判断"最后还活着的时间"，代价可忽略
  const timer = setInterval(() => {
    const mem = process.memoryUsage();
    emit('info', 'core', 'heartbeat', {
      pid,
      uptimeMs: uptimeMs(),
      rssMb: Math.round(mem.rss / 1024 / 1024),
      heapUsedMb: Math.round(mem.heapUsed / 1024 / 1024),
    });
  }, 5 * 60 * 1000);
  timer.unref();
}
