import { describe, expect, it } from 'vitest';
import type { RunnerMessageDTO } from '@ft/protocol';
import { buildHistory, normalizeRunnerParams, parseRunnerEvent } from './runner.js';

function msg(partial: Partial<RunnerMessageDTO>): RunnerMessageDTO {
  return {
    id: 'm',
    role: 'user',
    content: 'hi',
    createdAt: new Date().toISOString(),
    newTokens: null,
    promptTokens: null,
    elapsedSeconds: null,
    tokensPerSecond: null,
    template: null,
    stopped: false,
    error: null,
    ...partial,
  };
}

describe('运行参数归一化', () => {
  it('缺省值与深合并', () => {
    const p = normalizeRunnerParams({ maxNewTokens: 64 });
    expect(p.maxNewTokens).toBe(64);
    expect(p.temperature).toBeGreaterThan(0);
    expect(p.template).toBe('auto');
  });

  it('越界值夹到合法区间，而不是报错或透传', () => {
    const p = normalizeRunnerParams({ maxNewTokens: 99999, temperature: -1, topP: 3, repetitionPenalty: 10, maxContext: 8 });
    expect(p.maxNewTokens).toBe(4096);
    expect(p.temperature).toBe(0);
    expect(p.topP).toBe(1);
    expect(p.repetitionPenalty).toBe(2);
    expect(p.maxContext).toBe(128);
  });

  it('NaN 回落到默认值', () => {
    const p = normalizeRunnerParams({ maxNewTokens: Number.NaN });
    expect(p.maxNewTokens).toBe(256);
  });

  it('未知模板名回落到 auto', () => {
    expect(normalizeRunnerParams({ template: 'nope' as never }).template).toBe('auto');
    expect(normalizeRunnerParams({ template: 'alpaca' }).template).toBe('alpaca');
  });
});

describe('上下文历史构造', () => {
  it('丢弃报错消息与空内容，避免把失败回答喂回模型', () => {
    const history = buildHistory([
      msg({ role: 'user', content: '问题一' }),
      msg({ role: 'assistant', content: '', error: '显存不足' }),
      msg({ role: 'user', content: '问题二' }),
      msg({ role: 'assistant', content: '回答二' }),
      msg({ role: 'user', content: '   ' }),
    ]);
    expect(history).toEqual([
      { role: 'user', content: '问题一' },
      { role: 'user', content: '问题二' },
      { role: 'assistant', content: '回答二' },
    ]);
  });
});

describe('协议行解析', () => {
  it('解析协议行', () => {
    const evt = parseRunnerEvent('[FT-RUN] {"stage":"delta","reqId":"r1","text":"你"}');
    expect(evt).toMatchObject({ stage: 'delta', text: '你' });
  });

  it('忽略模型/库的噪声输出', () => {
    expect(parseRunnerEvent('Loading weights: 100%|██████████| 21/21')).toBeNull();
    expect(parseRunnerEvent('')).toBeNull();
    expect(parseRunnerEvent('[FT-RUN] not json')).toBeNull();
    expect(parseRunnerEvent('[FT-RUN] [1,2,3]')).toBeNull();
  });
});
