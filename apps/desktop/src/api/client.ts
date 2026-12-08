import type { ApiResult } from '@ft/protocol';

export class ApiError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly detail?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

/** Core 与前端同源（dev 经 Vite 代理 / 生产由 Core 托管静态文件），因此用相对路径。 */
const BASE = '';

export async function api<T>(path: string, init?: RequestInit & { json?: unknown }): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' };
  let body = init?.body;
  if (init?.json !== undefined) {
    headers['content-type'] = 'application/json';
    body = JSON.stringify(init.json);
  }
  let res: Response;
  try {
    res = await fetch(`${BASE}${path}`, { ...init, headers: { ...headers, ...(init?.headers as Record<string, string>) }, body });
  } catch (e) {
    throw new ApiError('FT-E9002', `无法连接 Core 服务`, (e as Error).message);
  }
  const text = await res.text();
  let parsed: ApiResult<T>;
  try {
    parsed = text ? (JSON.parse(text) as ApiResult<T>) : ({ ok: false, error: { code: 'FT-E9002', message: '空响应' } } as ApiResult<T>);
  } catch {
    throw new ApiError('FT-E9002', `响应不是合法 JSON（HTTP ${res.status}）`, text.slice(0, 300));
  }
  if (!parsed.ok) throw new ApiError(parsed.error.code, parsed.error.message, parsed.error.detail);
  return parsed.data;
}

export interface BootstrapInfo {
  token: string;
  coreVersion: string;
  dataDir: string;
  port: number;
  workerDir: string;
  schemaVersion: number;
}

export type SocketState = 'connecting' | 'open' | 'closed';

export interface SocketHandlers {
  onEvent: (event: string, payload: unknown) => void;
  onSnapshot: (payload: Record<string, unknown>) => void;
  onState: (state: SocketState, detail?: string) => void;
}

/** 带自动重连与 since 补发的 WS 客户端。 */
export class EventSocket {
  private ws: WebSocket | null = null;
  private lastSeq = 0;
  private closedByUser = false;
  private retry = 0;
  private heartbeat: number | null = null;

  constructor(
    private readonly token: string,
    private readonly handlers: SocketHandlers,
  ) {}

  connect(): void {
    this.closedByUser = false;
    const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${protocol}//${location.host}/ws?token=${encodeURIComponent(this.token)}${this.lastSeq ? `&since=${this.lastSeq}` : ''}`;
    this.handlers.onState('connecting');
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      this.retry = 0;
      this.handlers.onState('open');
      this.heartbeat = window.setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'ping' }));
      }, 20_000);
    };

    ws.onmessage = (msg) => {
      try {
        const env = JSON.parse(String(msg.data)) as { event: string; seq?: number; payload: unknown };
        if (typeof env.seq === 'number' && env.seq > this.lastSeq) this.lastSeq = env.seq;
        if (env.event === 'core_snapshot') this.handlers.onSnapshot(env.payload as Record<string, unknown>);
        else if (env.event !== 'pong') this.handlers.onEvent(env.event, env.payload);
      } catch {
        /* 忽略非法帧 */
      }
    };

    ws.onclose = () => {
      this.clearHeartbeat();
      if (this.closedByUser) {
        this.handlers.onState('closed');
        return;
      }
      this.handlers.onState('closed', '连接断开，正在重连');
      this.retry = Math.min(this.retry + 1, 6);
      const delay = 500 * 2 ** this.retry;
      window.setTimeout(() => this.connect(), delay);
    };

    ws.onerror = () => {
      /* onclose 会紧随其后，统一在那里处理重连 */
    };
  }

  close(): void {
    this.closedByUser = true;
    this.clearHeartbeat();
    this.ws?.close(1000, 'client closed');
    this.ws = null;
  }

  private clearHeartbeat(): void {
    if (this.heartbeat !== null) {
      window.clearInterval(this.heartbeat);
      this.heartbeat = null;
    }
  }
}
