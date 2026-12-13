#!/usr/bin/env node
/**
 * 运行模型（Playground）回归脚本：直接打 Core 的 HTTP + WS，不需要前端。
 *
 * 用法：
 *   FT_DATA_DIR=./.runtime-test FT_HOST_PORT=7417 node apps/host/dist/index.js   # 另开终端
 *   node scripts/verify-runner.mjs [模型名关键字] [--base-url http://127.0.0.1:7417]
 *
 * 覆盖：加载 → 就绪 → 流式回答 → 多轮上下文 → 中断生成 → 卸载。
 * 退出码 0 表示全部断言通过。
 */
import WebSocket from 'ws';

const args = process.argv.slice(2);
const baseIdx = args.indexOf('--base-url');
const BASE = baseIdx >= 0 ? args[baseIdx + 1] : process.env.FT_BASE ?? 'http://127.0.0.1:7417';
const keyword = (baseIdx >= 0 ? args.filter((_, i) => i !== baseIdx && i !== baseIdx + 1)[0] : args[0]) ?? '';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(path, init) {
  const res = await fetch(BASE + path, init);
  const body = JSON.parse(await res.text());
  if (!body.ok) throw new Error(`${body.error.code} ${body.error.message} ${body.error.detail ?? ''}`);
  return body.data;
}
const post = (p, json) =>
  call(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(json) });

function assert(cond, message) {
  if (!cond) throw new Error(`断言失败: ${message}`);
  console.log(`  ✓ ${message}`);
}

async function waitState(id, wanted, timeoutMs = 180_000) {
  const deadline = Date.now() + timeoutMs;
  let s = (await call(`/api/runners/${id}`)).runner;
  while (Date.now() < deadline) {
    if (wanted.includes(s.state)) return s;
    if (s.state === 'FAILED') return s;
    await sleep(500);
    s = (await call(`/api/runners/${id}`)).runner;
  }
  return s;
}

async function waitMessages(id, count, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs;
  let s = (await call(`/api/runners/${id}`)).runner;
  while (Date.now() < deadline) {
    if (s.state === 'READY' && s.messages.length >= count) return s;
    if (s.state === 'FAILED') return s;
    await sleep(300);
    s = (await call(`/api/runners/${id}`)).runner;
  }
  return s;
}

console.log(`Core: ${BASE}`);

const models = (await call('/api/models')).models;
const env = (await call('/api/environments')).environments.find(
  (e) => e.status === 'ready' && e.runtimeId.startsWith('rt_wsl'),
);
assert(Boolean(env), `找到 ready 的 WSL 环境（${env?.name ?? '无'}）`);

const candidates = models.filter((m) => m.kind !== 'lora_adapter');
const target = keyword ? candidates.find((m) => m.name.includes(keyword)) : candidates[0];
assert(Boolean(target), `找到待测模型（${target?.name ?? '无'}）`);

// 一次只跑一个会话，避免显存叠加干扰结果
for (const r of (await call('/api/runners')).runners) {
  if (r.state !== 'CLOSED' && r.state !== 'FAILED') await call(`/api/runners/${r.id}`, { method: 'DELETE' });
}
await sleep(1500);

/* --------------------------------- 加载 --------------------------------- */
const created = await post('/api/runners', {
  modelId: target.id,
  environmentId: env.id,
  system: '你是一个简洁的中文助手。',
  params: { maxNewTokens: 64, temperature: 0, template: 'auto' },
});
const id = created.runner.id;
const ready = await waitState(id, ['READY']);
console.log(`\n[加载] ${target.name} → ${ready.state} device=${ready.device} ${ready.loadSeconds}s`);
assert(ready.state === 'READY', '模型加载进入 READY');
assert(Boolean(ready.modelPath), `路径已映射到运行时视角（${ready.modelPath}）`);

/* ------------------------------- 流式回答 -------------------------------- */
const boot = await call('/api/bootstrap');
const ws = new WebSocket(`${BASE.replace('http', 'ws')}/ws?token=${encodeURIComponent(boot.token)}`);
const deltas = [];
ws.on('message', (raw) => {
  try {
    const e = JSON.parse(String(raw));
    if (e.event === 'runner_delta') deltas.push(e.payload);
  } catch {
    /* 忽略非 JSON 帧 */
  }
});
await new Promise((res, rej) => {
  ws.on('open', res);
  ws.on('error', rej);
});

await post(`/api/runners/${id}/messages`, { content: '用一句话介绍你自己。' });
const first = await waitMessages(id, 2);
const answer = first.messages.at(-1);
console.log(`\n[对话] ${JSON.stringify(answer.content).slice(0, 100)}`);
assert(first.messages.length === 2, '用户消息与回答各落定一条');
assert(answer.error === null, '生成无错误');
assert(Number.isFinite(answer.newTokens), `统计到 tokens（${answer.newTokens} tok, ${answer.tokensPerSecond} tok/s）`);
assert(deltas.length > 0, `收到流式分片（${deltas.length} 帧）`);

/* ------------------------------- 多轮上下文 ------------------------------- */
await post(`/api/runners/${id}/messages`, { content: '再说短一点。' });
const second = await waitMessages(id, 4);
assert(second.messages.length === 4, '第二轮把历史一起带入（messages=4）');

/* -------------------------------- 中断生成 ------------------------------- */
await call(`/api/runners/${id}`, {
  method: 'PATCH',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ params: { maxNewTokens: 512, temperature: 0.7 } }),
});
await post(`/api/runners/${id}/messages`, { content: '详细解释梯度下降，越详细越好。' });
let stopped = false;
for (let i = 0; i < 60; i += 1) {
  await sleep(200);
  const s = (await call(`/api/runners/${id}`)).runner;
  if (s.state === 'BUSY' && s.pending.length > 24) {
    await post(`/api/runners/${id}/stop`, {});
    stopped = true;
    break;
  }
  if (s.state === 'READY' && s.messages.length >= 6) break;
}
const afterStop = await waitMessages(id, 6);
const last = afterStop.messages.at(-1);
console.log(`\n[中断] stopped=${last.stopped} tokens=${last.newTokens}`);
if (stopped) assert(last.stopped === true, '生成被中断且标记 stopped');
else console.log('  ! 生成过快，未能在中途下发 stop（模型越大越容易命中）');

/* --------------------------------- 卸载 --------------------------------- */
const closed = await call(`/api/runners/${id}`, { method: 'DELETE' });
assert(closed.runner.state === 'CLOSED', '卸载后状态为 CLOSED');
await sleep(2500);
const list = (await call('/api/runners')).runners;
assert(
  list.some((r) => r.id === id),
  '会话历史仍可查询（不因卸载丢失）',
);

ws.close();
console.log('\n全部通过');
