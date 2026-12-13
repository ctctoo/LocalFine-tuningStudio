import fs from 'node:fs';
import path from 'node:path';
import type { ChildProcess } from 'node:child_process';
import { FtError } from '@ft/protocol';
import type { RunnerMessageDTO, RunnerParams, RunnerSessionDTO, RunnerState } from '@ft/protocol';
import type { EventBus } from '../events/bus.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { AppPaths } from '../util/paths.js';
import { safeJoin } from '../util/paths.js';
import { killTree } from '../util/exec.js';
import type { Db } from '../store/driver.js';
import { environmentRepo, modelRepo } from '../store/repos.js';
import { createLogger } from '../logger.js';
import { newId } from '../util/ids.js';
import type { ModelService } from '../datasets/service.js';

const log = createLogger('runner');

/** 生成看门狗：GPU 卡住时不会自己醒，必须由宿主兜底。 */
const GENERATE_TIMEOUT_MS = 10 * 60 * 1000;
/** 流式片段合并窗口：137 tok/s 的模型逐 token 推帧会把 WS 打满。 */
const DELTA_FLUSH_MS = 40;
const DEFAULT_PARAMS: RunnerParams = {
  maxNewTokens: 256,
  temperature: 0.7,
  topP: 0.9,
  repetitionPenalty: 1.05,
  maxContext: 4096,
  template: 'auto',
};

export interface CreateRunnerInput {
  modelId: string;
  adapterModelId?: string;
  environmentId?: string;
  system?: string;
  params?: Partial<RunnerParams>;
  dtype?: 'bfloat16' | 'float16' | 'float32';
}

interface Handle {
  dto: RunnerSessionDTO;
  child: ChildProcess;
  logStream: fs.WriteStream;
  buffer: string;
  dir: string;
  configPath: string;
  sessionPath: string;
  watchdog: NodeJS.Timeout | null;
  deltaBuf: string;
  deltaTimer: NodeJS.Timeout | null;
  /** 主动关闭中：进程退出与迟到事件都不再改状态 */
  closing: boolean;
  exitCode: number | null;
}

/**
 * 运行模型：加载一次模型，常驻进程，多轮对话。
 *
 * 为什么不像 compare 那样每次起进程：7B 模型加载要几十秒到几分钟，
 * 每次对话都重来一遍没有可用性。所以这里是长活进程 + stdin 命令流。
 *
 * 状态机：LOADING → READY ⇄ BUSY，任意时刻可 FAILED；close 后 CLOSED。
 */
export class RunnerManager {
  private readonly sessions = new Map<string, Handle>();
  private readonly archived = new Map<string, RunnerSessionDTO>();

  constructor(
    private readonly db: Db,
    private readonly providers: ProviderRegistry,
    private readonly bus: EventBus,
    private readonly paths: AppPaths,
    private readonly workerDir: string,
    private readonly models: ModelService,
  ) {
    this.restore();
  }

  /* --------------------------------- 查询 --------------------------------- */

  list(): RunnerSessionDTO[] {
    const live = [...this.sessions.values()].map((h) => snapshot(h.dto));
    const liveIds = new Set(live.map((s) => s.id));
    const rest = [...this.archived.values()].filter((s) => !liveIds.has(s.id)).map(snapshot);
    return [...live, ...rest].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  get(id: string): RunnerSessionDTO {
    const live = this.sessions.get(id);
    if (live) return snapshot(live.dto);
    const archived = this.archived.get(id);
    if (archived) return snapshot(archived);
    throw new FtError('FT_E9002', `会话不存在: ${id}`);
  }

  /* --------------------------------- 生命周期 ------------------------------- */

  async create(input: CreateRunnerInput): Promise<RunnerSessionDTO> {
    if (!input.modelId) throw new FtError('FT_E2002', '缺少 modelId');

    const base = modelRepo.get(this.db, input.modelId);
    if (!base) throw new FtError('FT_E4001', `模型不存在: ${input.modelId}`);
    const baseDetail = this.models.get(input.modelId);
    if (baseDetail.kind === 'lora_adapter') {
      throw new FtError('FT_E4001', '基座不能是 adapter', '请选择完整模型作为基座，adapter 单独指定');
    }

    let adapterName: string | null = null;
    let adapterPath: string | null = null;
    if (input.adapterModelId) {
      const adapter = modelRepo.get(this.db, input.adapterModelId);
      if (!adapter) throw new FtError('FT_E4001', `adapter 不存在: ${input.adapterModelId}`);
      const adapterDetail = this.models.get(input.adapterModelId);
      if (adapterDetail.kind !== 'lora_adapter') {
        throw new FtError('FT_E4001', `所选模型不是 LoRA adapter（${adapterDetail.kind}）`);
      }
      adapterName = adapter.name;
      adapterPath = adapter.path;
    }

    const env = this.resolveEnvironment(input.environmentId);
    const provider = this.providers.requireOrRestore(env.runtime_id);
    const python = provider.venvPython(env.root_path);

    const id = newId('run');
    const dir = safeJoin(this.paths.dataDir, 'runners', id);
    fs.mkdirSync(dir, { recursive: true });

    const params = normalizeRunnerParams(input.params);
    const dtype = input.dtype ?? 'bfloat16';
    const warnings: string[] = [];
    const active = [...this.sessions.values()].filter((h) => h.dto.state !== 'CLOSED' && h.dto.state !== 'FAILED');
    if (active.length > 0) {
      warnings.push(`已有 ${active.length} 个会话在运行，同时加载多个模型会叠加显存占用`);
    }

    const dto: RunnerSessionDTO = {
      id,
      state: 'LOADING',
      modelId: base.id,
      modelName: base.name,
      adapterModelId: input.adapterModelId ?? null,
      adapterName,
      environmentId: env.id,
      runtimeId: env.runtime_id,
      modelPath: null,
      system: (input.system ?? '').trim(),
      params,
      messages: [],
      pending: '',
      pendingId: null,
      device: null,
      dtype,
      templateUsed: null,
      hasChatTemplate: null,
      lastPrompt: null,
      loadSeconds: null,
      errorCode: null,
      errorMessage: null,
      warnings,
      createdAt: new Date().toISOString(),
      loadedAt: null,
      closedAt: null,
      logPath: safeJoin(this.paths.logsDir, `runner-${id}.log`),
    };

    await this.launch(dto, provider, env.root_path, base.path, adapterPath, dir);
    return snapshot(dto);
  }

  async send(id: string, content: string): Promise<RunnerSessionDTO> {
    const handle = this.requireLive(id);
    const dto = handle.dto;
    if (dto.state !== 'READY') {
      const reason = dto.state === 'BUSY' ? '上一个回答还在生成' : `会话状态不是就绪（${dto.state}）`;
      throw new FtError('FT_E2001', reason);
    }
    const text = (content ?? '').trim();
    if (!text) throw new FtError('FT_E2002', '消息不能为空');

    dto.messages.push({
      id: newId('msg'),
      role: 'user',
      content: text,
      createdAt: new Date().toISOString(),
      newTokens: null,
      promptTokens: null,
      elapsedSeconds: null,
      tokensPerSecond: null,
      template: null,
      stopped: false,
      error: null,
    });

    const reqId = newId('msg');
    dto.pendingId = reqId;
    dto.pending = '';
    dto.state = 'BUSY';
    dto.errorCode = null;
    dto.errorMessage = null;
    handle.deltaBuf = '';
    this.emitState(handle);
    this.persist(handle);

    try {
      this.write(handle, {
        type: 'generate',
        reqId,
        messages: buildHistory(dto.messages),
        system: dto.system || null,
        params: dto.params,
      });
    } catch (e) {
      this.failPending(handle, 'FT_E5003', (e as Error).message);
      throw e;
    }

    if (handle.watchdog) clearTimeout(handle.watchdog);
    handle.watchdog = setTimeout(() => {
      log.warn('generation watchdog fired', { runnerId: id, reqId });
      try {
        this.write(handle, { type: 'stop' });
      } catch {
        /* 进程可能已退出 */
      }
      this.failPending(handle, 'FT_E2003', '生成超时（超过 10 分钟），已中断');
    }, GENERATE_TIMEOUT_MS);

    return snapshot(dto);
  }

  async stop(id: string): Promise<RunnerSessionDTO> {
    const handle = this.sessions.get(id);
    if (!handle) {
      const archived = this.archived.get(id);
      if (archived) return snapshot(archived);
      throw new FtError('FT_E9002', `会话不存在: ${id}`);
    }
    if (handle.dto.state === 'BUSY') {
      try {
        this.write(handle, { type: 'stop' });
      } catch (e) {
        this.failPending(handle, 'FT_E5003', `下发中断失败: ${(e as Error).message}`);
      }
    }
    return snapshot(handle.dto);
  }

  /** 清空上下文：模型不重新加载，只丢弃历史。 */
  reset(id: string): RunnerSessionDTO {
    const handle = this.requireLive(id);
    if (handle.dto.state === 'BUSY') throw new FtError('FT_E2001', '生成中不能清空上下文');
    handle.dto.messages = [];
    handle.dto.pending = '';
    handle.dto.pendingId = null;
    this.persist(handle);
    this.emitState(handle);
    return snapshot(handle.dto);
  }

  /** 调整系统提示词与生成参数；已在上下文里的历史不受影响。 */
  update(id: string, input: { system?: string; params?: Partial<RunnerParams> }): RunnerSessionDTO {
    const handle = this.requireLive(id);
    if (handle.dto.state === 'BUSY') throw new FtError('FT_E2001', '生成中不能修改参数');
    if (typeof input.system === 'string') handle.dto.system = input.system.trim();
    if (input.params) handle.dto.params = normalizeRunnerParams({ ...handle.dto.params, ...input.params });
    this.persist(handle);
    this.emitState(handle);
    return snapshot(handle.dto);
  }

  /** 卸载模型：先请进程自退（等生成收尾），超时再强杀。 */
  close(id: string): RunnerSessionDTO {
    const handle = this.sessions.get(id);
    if (!handle) {
      const archived = this.archived.get(id);
      if (!archived) throw new FtError('FT_E9002', `会话不存在: ${id}`);
      return snapshot(archived);
    }
    if (handle.closing) return snapshot(handle.dto);

    handle.closing = true;
    if (handle.watchdog) {
      clearTimeout(handle.watchdog);
      handle.watchdog = null;
    }
    try {
      this.write(handle, { type: 'exit' });
    } catch {
      /* stdin 已断，直接进入强杀 */
    }
    const child = handle.child;
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.pid) killTree(child.pid);
    }, 3000);
    timer.unref?.();

    handle.dto.state = 'CLOSED';
    handle.dto.closedAt = new Date().toISOString();
    handle.dto.pending = '';
    handle.dto.pendingId = null;
    this.persist(handle);
    this.emitState(handle);
    log.info('runner closing', { runnerId: id });
    return snapshot(handle.dto);
  }

  /** Core 退出时调用：不能让推理进程变成孤儿占着显存。 */
  shutdown(): void {
    for (const handle of this.sessions.values()) {
      handle.closing = true;
      try {
        this.write(handle, { type: 'exit' });
      } catch {
        /* ignore */
      }
      const child = handle.child;
      if (child.exitCode === null && child.pid) {
        try {
          killTree(child.pid);
        } catch {
          /* ignore */
        }
      }
    }
    this.sessions.clear();
  }

  /* --------------------------------- internals ---------------------------- */

  private async launch(
    dto: RunnerSessionDTO,
    provider: ReturnType<ProviderRegistry['requireOrRestore']>,
    envRoot: string,
    baseHost: string,
    adapterHost: string | null,
    dir: string,
  ): Promise<void> {
    const scriptHost = path.join(this.workerDir, 'ftstudio_worker', 'run_runner.py');
    if (!fs.existsSync(scriptHost)) throw new FtError('FT_E5003', `找不到运行脚本: ${scriptHost}`);

    const baseRuntime = provider.toRuntimePath(baseHost);
    if (!baseRuntime) throw new FtError('FT_E1203', `模型路径无法映射到运行时: ${baseHost}`);
    const adapterRuntime = adapterHost ? provider.toRuntimePath(adapterHost) : null;
    if (adapterHost && !adapterRuntime) throw new FtError('FT_E1203', `adapter 路径无法映射: ${adapterHost}`);
    const scriptRuntime = provider.toRuntimePath(scriptHost);
    if (!scriptRuntime) throw new FtError('FT_E1203', `脚本路径无法映射: ${scriptHost}`);

    const configPath = safeJoin(dir, 'session_config.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({ base_model: baseRuntime, adapter: adapterRuntime, dtype: dto.dtype }, null, 2),
      'utf8',
    );
    const configRuntime = provider.toRuntimePath(configPath);
    if (!configRuntime) throw new FtError('FT_E1203', `配置路径无法映射: ${configPath}`);
    dto.modelPath = adapterRuntime ? `${baseRuntime} + ${adapterRuntime}` : baseRuntime;

    const python = provider.venvPython(envRoot);
    const logStream = fs.createWriteStream(dto.logPath, { flags: 'a' });
    const child = provider.spawn({
      command: python,
      args: [scriptRuntime, configRuntime],
      cwd: dir,
      env: { PYTHONUNBUFFERED: '1' },
    });

    const handle: Handle = {
      dto,
      child,
      logStream,
      buffer: '',
      dir,
      configPath,
      sessionPath: safeJoin(dir, 'session.json'),
      watchdog: null,
      deltaBuf: '',
      deltaTimer: null,
      closing: false,
      exitCode: null,
    };
    this.sessions.set(dto.id, handle);
    this.persist(handle);
    this.emitState(handle);

    child.stdout?.on('data', (chunk: Buffer) => this.onStdout(handle, chunk.toString('utf8'), logStream));
    child.stderr?.on('data', (chunk: Buffer) => logStream.write(chunk));

    child.on('error', (err) => {
      this.markDead(handle, 'FT_E5003', `推理进程启动失败: ${err.message}`);
    });

    child.on('close', (code, signal) => {
      handle.exitCode = code;
      logStream.end();
      if (handle.closing || dto.state === 'CLOSED') {
        this.sessions.delete(dto.id);
        this.archived.set(dto.id, dto);
        return;
      }
      const detail = `推理进程退出（code=${code ?? 'null'}${signal ? `, signal=${signal}` : ''}）`;
      this.markDead(handle, 'FT_E5003', detail);
      this.sessions.delete(dto.id);
      this.archived.set(dto.id, dto);
    });
  }

  private onStdout(handle: Handle, text: string, logStream: fs.WriteStream): void {
    logStream.write(text);
    handle.buffer += text;
    const lines = handle.buffer.split('\n');
    handle.buffer = lines.pop() ?? '';
    for (const line of lines) {
      const evt = parseRunnerEvent(line);
      if (evt) this.onEvent(handle, evt);
    }
  }

  private onEvent(handle: Handle, evt: Record<string, unknown>): void {
    const dto = handle.dto;
    if (handle.closing) return;
    const stage = String(evt.stage ?? '');
    const reqId = typeof evt.reqId === 'string' ? evt.reqId : null;

    switch (stage) {
      case 'ready': {
        dto.state = 'READY';
        dto.device = typeof evt.device === 'string' ? evt.device : null;
        dto.templateUsed = null;
        dto.hasChatTemplate = typeof evt.hasChatTemplate === 'boolean' ? evt.hasChatTemplate : null;
        dto.loadSeconds = typeof evt.loadSeconds === 'number' ? evt.loadSeconds : null;
        dto.loadedAt = new Date().toISOString();
        // 位置编码上限才是真实可用上下文，不能只信用户填的值
        const modelMax = typeof evt.maxContext === 'number' ? evt.maxContext : null;
        if (modelMax && modelMax > 0) dto.params.maxContext = Math.min(dto.params.maxContext, modelMax);
        this.persist(handle);
        this.emitState(handle);
        log.info('runner ready', { runnerId: dto.id, device: dto.device, loadSeconds: dto.loadSeconds });
        break;
      }
      case 'started': {
        dto.state = 'BUSY';
        dto.templateUsed = typeof evt.template === 'string' ? evt.template : null;
        dto.lastPrompt = typeof evt.promptPreview === 'string' ? evt.promptPreview : null;
        this.emitState(handle);
        break;
      }
      case 'context_trimmed': {
        const dropped = typeof evt.dropped === 'number' ? evt.dropped : 0;
        if (dropped > 0) {
          const note = `上下文超限，已丢弃最早 ${dropped} 条历史`;
          if (!dto.warnings.includes(note)) dto.warnings.push(note);
        }
        break;
      }
      case 'delta': {
        const piece = typeof evt.text === 'string' ? evt.text : '';
        if (!piece) break;
        dto.pending += piece;
        handle.deltaBuf += piece;
        if (!handle.deltaTimer) {
          handle.deltaTimer = setTimeout(() => this.flushDelta(handle), DELTA_FLUSH_MS);
        }
        break;
      }
      case 'completed': {
        this.flushDelta(handle);
        if (handle.watchdog) {
          clearTimeout(handle.watchdog);
          handle.watchdog = null;
        }
        const text = typeof evt.text === 'string' ? evt.text : dto.pending;
        const message: RunnerMessageDTO = {
          id: dto.pendingId ?? newId('msg'),
          role: 'assistant',
          content: text,
          createdAt: new Date().toISOString(),
          newTokens: numOrNull(evt.newTokens),
          promptTokens: numOrNull(evt.promptTokens),
          elapsedSeconds: numOrNull(evt.elapsedSeconds),
          tokensPerSecond: numOrNull(evt.tokensPerSecond),
          template: typeof evt.template === 'string' ? evt.template : null,
          stopped: evt.stopped === true,
          error: null,
        };
        dto.messages.push(message);
        dto.pending = '';
        dto.pendingId = null;
        dto.state = 'READY';
        this.persist(handle);
        this.bus.emit('runner_message', { runnerId: dto.id, message }, dto.id);
        this.emitState(handle);
        break;
      }
      case 'too_long': {
        this.failPending(handle, 'FT_E2002', String(evt.message ?? '输入超出上下文窗口'));
        break;
      }
      case 'failed': {
        const code = typeof evt.code === 'string' ? evt.code : 'FT_E5001';
        const message = typeof evt.message === 'string' ? evt.message : '生成失败';
        if (reqId && dto.pendingId) {
          this.failPending(handle, code, message, typeof evt.detail === 'string' ? evt.detail : null);
        } else {
          // 加载阶段失败：进程已无法使用
          this.markDead(handle, code, message);
        }
        break;
      }
      case 'generate_error': {
        log.warn('generate error', { runnerId: dto.id, detail: evt.detail });
        break;
      }
      case 'bye': {
        // 进程主动道别，close 分支会处理剩余清理
        break;
      }
      default:
        break;
    }
  }

  private flushDelta(handle: Handle): void {
    if (handle.deltaTimer) {
      clearTimeout(handle.deltaTimer);
      handle.deltaTimer = null;
    }
    if (!handle.deltaBuf) return;
    const text = handle.deltaBuf;
    handle.deltaBuf = '';
    this.bus.emitEphemeral('runner_delta', { runnerId: handle.dto.id, messageId: handle.dto.pendingId, text }, handle.dto.id);
  }

  private failPending(handle: Handle, code: string, message: string, detail: string | null = null): void {
    const dto = handle.dto;
    if (handle.watchdog) {
      clearTimeout(handle.watchdog);
      handle.watchdog = null;
    }
    this.flushDelta(handle);
    const partial = dto.pending;
    dto.messages.push({
      id: dto.pendingId ?? newId('msg'),
      role: 'assistant',
      content: partial,
      createdAt: new Date().toISOString(),
      newTokens: null,
      promptTokens: null,
      elapsedSeconds: null,
      tokensPerSecond: null,
      template: dto.templateUsed,
      stopped: false,
      error: detail ? `${message}：${detail}` : message,
    });
    dto.pending = '';
    dto.pendingId = null;
    dto.state = 'READY';
    dto.errorCode = code;
    dto.errorMessage = message;
    this.persist(handle);
    this.emitState(handle);
    log.warn('runner generate failed', { runnerId: dto.id, code, message });
  }

  private markDead(handle: Handle, code: string, message: string): void {
    const dto = handle.dto;
    if (handle.watchdog) {
      clearTimeout(handle.watchdog);
      handle.watchdog = null;
    }
    if (handle.deltaTimer) {
      clearTimeout(handle.deltaTimer);
      handle.deltaTimer = null;
    }
    dto.state = 'FAILED';
    dto.errorCode = code;
    dto.errorMessage = message;
    dto.pending = '';
    dto.pendingId = null;
    dto.closedAt = dto.closedAt ?? new Date().toISOString();
    this.persist(handle);
    this.emitState(handle);
    log.warn('runner dead', { runnerId: dto.id, code, message });
  }

  private write(handle: Handle, cmd: unknown): void {
    const stdin = handle.child.stdin;
    if (!stdin || stdin.destroyed) throw new FtError('FT_E9002', '推理进程 stdin 已关闭');
    stdin.write(JSON.stringify(cmd) + '\n');
  }

  private emitState(handle: Handle): void {
    this.bus.emit(
      'runner_state',
      {
        runnerId: handle.dto.id,
        state: handle.dto.state,
        device: handle.dto.device,
        templateUsed: handle.dto.templateUsed,
        pending: handle.dto.pending,
        pendingId: handle.dto.pendingId,
        errorCode: handle.dto.errorCode,
        errorMessage: handle.dto.errorMessage,
        warnings: handle.dto.warnings,
        params: handle.dto.params,
        loadSeconds: handle.dto.loadSeconds,
      },
      handle.dto.id,
    );
  }

  private persist(handle: Handle): void {
    try {
      fs.writeFileSync(handle.sessionPath, JSON.stringify(handle.dto, null, 2), 'utf8');
    } catch (e) {
      log.warn('persist failed', { runnerId: handle.dto.id, error: (e as Error).message });
    }
  }

  private restore(): void {
    const dir = path.join(this.paths.dataDir, 'runners');
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = path.join(dir, entry.name, 'session.json');
      if (!fs.existsSync(file)) continue;
      try {
        const dto = JSON.parse(fs.readFileSync(file, 'utf8')) as RunnerSessionDTO;
        if (!dto?.id) continue;
        // Core 重启后进程已不存在：历史只读，不能伪装成还能继续对话
        dto.state = 'CLOSED' as RunnerState;
        dto.pending = '';
        dto.pendingId = null;
        dto.closedAt = dto.closedAt ?? new Date().toISOString();
        this.archived.set(dto.id, dto);
      } catch {
        /* 损坏的会话记录不影响其它会话 */
      }
    }
    if (this.archived.size > 0) log.info('restored runner history', { count: this.archived.size });
  }

  private requireLive(id: string): Handle {
    const handle = this.sessions.get(id);
    if (!handle) throw new FtError('FT_E9002', `会话未在运行（可能是历史会话）: ${id}`);
    return handle;
  }

  private resolveEnvironment(environmentId?: string) {
    if (environmentId) {
      const env = environmentRepo.get(this.db, environmentId);
      if (!env) throw new FtError('FT_E1103', `环境不存在: ${environmentId}`);
      if (env.status !== 'ready') throw new FtError('FT_E1103', `环境状态不是 ready: ${env.status}`);
      return env;
    }
    const ready = environmentRepo.list(this.db).filter((e) => e.status === 'ready');
    if (ready.length === 0) throw new FtError('FT_E1101', '没有可用环境，无法加载模型');
    return ready[0]!;
  }
}

/* --------------------------------- 工具函数 -------------------------------- */

function snapshot(dto: RunnerSessionDTO): RunnerSessionDTO {
  return JSON.parse(JSON.stringify(dto)) as RunnerSessionDTO;
}

/** stdout 行解析：只认协议前缀，模型的进度条/警告一律当噪声丢掉。 */
export function parseRunnerEvent(line: string): Record<string, unknown> | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('[FT-RUN] ')) return null;
  try {
    const parsed = JSON.parse(trimmed.slice('[FT-RUN] '.length)) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function numOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** 只把有内容的问答传给模型：带 error 的 assistant 消息不该进入上下文。 */
export function buildHistory(messages: RunnerMessageDTO[]): { role: string; content: string }[] {
  return messages
    .filter((m) => !m.error && m.content.trim().length > 0)
    .map((m) => ({ role: m.role, content: m.content }));
}

export function normalizeRunnerParams(input?: Partial<RunnerParams> | null): RunnerParams {
  const merged = { ...DEFAULT_PARAMS, ...(input ?? {}) };
  const clamp = (value: number, min: number, max: number, fallback: number): number => {
    if (!Number.isFinite(value)) return fallback;
    return Math.min(Math.max(value, min), max);
  };
  const template = merged.template === 'chat' || merged.template === 'alpaca' ? merged.template : 'auto';
  return {
    maxNewTokens: Math.round(clamp(merged.maxNewTokens, 1, 4096, DEFAULT_PARAMS.maxNewTokens)),
    temperature: clamp(merged.temperature, 0, 2, DEFAULT_PARAMS.temperature),
    topP: clamp(merged.topP, 0.05, 1, DEFAULT_PARAMS.topP),
    repetitionPenalty: clamp(merged.repetitionPenalty, 0.5, 2, DEFAULT_PARAMS.repetitionPenalty),
    maxContext: Math.round(clamp(merged.maxContext, 128, 131072, DEFAULT_PARAMS.maxContext)),
    template,
  };
}
