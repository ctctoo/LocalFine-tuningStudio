import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, type WebSocket } from 'ws';
import { FtError, httpStatusOf, isFtError } from '@ft/protocol';
import type { CoreContext } from './routes.js';
import { parseBody, registerRoutes } from './routes.js';
import { Router } from './router.js';
import { createLogger } from '../logger.js';
import { datasetRepo, environmentRepo, taskRepo, toDatasetDTO, toEnvironmentDTO, toTaskDTO } from '../store/repos.js';

const log = createLogger('server');
const moduleDir = path.dirname(fileURLToPath(import.meta.url));

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
};

function findUiDir(): string | null {
  const candidates = [
    process.env.FT_UI_DIR,
    path.resolve(moduleDir, '../../../desktop/dist'),
    path.resolve(moduleDir, '../../../../desktop/dist'),
    path.resolve(process.cwd(), 'apps/desktop/dist'),
  ].filter((x): x is string => Boolean(x));
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'index.html'))) return c;
  }
  return null;
}

function allowedOrigins(port: number): Set<string> {
  return new Set([
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    'http://127.0.0.1:5173',
    'http://localhost:5173',
    'tauri://localhost',
    'https://tauri.localhost',
  ]);
}

export interface ServerHandle {
  server: http.Server;
  close: () => Promise<void>;
  uiDir: string | null;
  clients: number;
}

export function createServer(ctx: CoreContext): ServerHandle {
  const router = new Router();
  registerRoutes(router, ctx);
  const origins = allowedOrigins(ctx.config.port);
  const uiDir = findUiDir();

  const server = http.createServer(async (req, res) => {
    const started = Date.now();
    const url = new URL(req.url ?? '/', `http://${ctx.config.host}:${ctx.config.port}`);

    const origin = req.headers.origin;
    if (origin && !origins.has(origin)) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'FT-E9001', message: 'Origin 不被允许' } }));
      return;
    }

    if (url.pathname.startsWith('/api/')) {
      const match = router.match(req.method ?? 'GET', url.pathname);
      if (!match) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, error: { code: 'FT-E1001', message: `未知接口: ${url.pathname}` } }));
        return;
      }
      try {
        const body = req.method === 'POST' || req.method === 'PATCH' || req.method === 'DELETE' ? await parseBody(req) : null;
        const result = await match.handler({ req, res, params: match.params, query: url.searchParams, body });
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: true, data: result ?? null }));
      } catch (e) {
        const err = isFtError(e) ? e : new FtError('FT_E9002', (e as Error).message);
        if (!isFtError(e)) log.error('handler failed', { path: url.pathname, error: (e as Error).stack ?? String(e) });
        const status = isFtError(e) ? e.httpStatus : httpStatusOf(err.code);
        res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: err.toJSON() }));
      }
      log.debug('api', { method: req.method, path: url.pathname, ms: Date.now() - started });
      return;
    }

    // 静态前端（未启用 Tauri 壳时也能直接访问）
    if (uiDir) {
      const rel = url.pathname === '/' ? '/index.html' : url.pathname;
      const filePath = path.resolve(uiDir, `.${rel}`);
      if (filePath.startsWith(uiDir) && fs.existsSync(filePath) && fs.statSync(filePath).isFile()) {
        res.writeHead(200, { 'content-type': MIME[path.extname(filePath)] ?? 'application/octet-stream' });
        fs.createReadStream(filePath).pipe(res);
        return;
      }
      // SPA fallback
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      fs.createReadStream(path.join(uiDir, 'index.html')).pipe(res);
      return;
    }

    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(
      `<!doctype html><meta charset="utf-8"><title>FineTune Studio Core</title>
       <body style="font-family:system-ui;padding:40px;background:#0e1116;color:#e6edf3">
       <h2>Core 已运行</h2><p>未找到前端构建产物（apps/desktop/dist）。</p>
       <p>开发模式请访问 Vite：<code>http://127.0.0.1:5173</code>；或执行 <code>npm run build</code> 后重试。</p>
       <p>API: <a style="color:#58a6ff" href="/api/health">/api/health</a></p></body>`,
    );
  });

  /* ------------------------------- WebSocket ------------------------------- */
  const wss = new WebSocketServer({ noServer: true });
  const alive = new Set<WebSocket>();

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', `http://127.0.0.1:${ctx.config.port}`);
    if (url.pathname !== '/ws') {
      socket.destroy();
      return;
    }
    const origin = req.headers.origin;
    if (origin && !origins.has(origin)) {
      socket.destroy();
      return;
    }
    const token = url.searchParams.get('token');
    if (token !== ctx.config.wsToken) {
      log.warn('ws rejected: bad token', { hasToken: Boolean(token) });
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
  });

  wss.on('connection', (ws: WebSocket, req: http.IncomingMessage) => {
    const url = new URL(req.url ?? '/ws', 'http://x');
    const since = Number(url.searchParams.get('since') ?? NaN);
    alive.add(ws);
    log.info('ws connected', { clients: alive.size });

    const snapshot = buildSnapshot(ctx);
    ws.send(JSON.stringify({ v: 1, event: 'core_snapshot', ts: new Date().toISOString(), seq: ctx.bus.lastSeq, payload: snapshot }));

    if (Number.isFinite(since)) {
      for (const e of ctx.bus.historySince(since)) ws.send(JSON.stringify(e));
    }

    const unsubscribe = ctx.bus.subscribe((envelope) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(envelope));
    });

    ws.on('close', () => {
      unsubscribe();
      alive.delete(ws);
      log.info('ws closed', { clients: alive.size });
    });
    ws.on('error', () => {
      unsubscribe();
      alive.delete(ws);
    });
    ws.on('message', (data) => {
      // 心跳回执
      try {
        const msg = JSON.parse(String(data)) as { type?: string };
        if (msg.type === 'ping') ws.send(JSON.stringify({ v: 1, event: 'pong', ts: new Date().toISOString(), seq: 0, payload: {} }));
      } catch {
        /* 忽略非 JSON 客户端消息 */
      }
    });
  });

  return {
    server,
    uiDir,
    get clients() {
      return alive.size;
    },
    close: async () => {
      for (const ws of alive) {
        try {
          ws.close(1001, 'core shutting down');
        } catch {
          /* ignore */
        }
      }
      alive.clear();
      await new Promise<void>((resolve) => {
        wss.close(() => resolve());
      });
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    },
  };
}

export function buildSnapshot(ctx: CoreContext) {
  return {
    probes: ctx.probe,
    runtimes: ctx.probe ? ctx.providers.dtoList(ctx.probe) : [],
    environments: environmentRepo.list(ctx.db).map(toEnvironmentDTO),
    models: ctx.models.list(),
    datasets: datasetRepo.list(ctx.db).map(toDatasetDTO),
    tasks: taskRepo.list(ctx.db, 50).map(toTaskDTO),
    coreVersion: '0.1.0',
  };
}
