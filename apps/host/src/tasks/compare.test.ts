import { describe, expect, it } from 'vitest';
import { compareStageProgress, normalizePrompts } from './compare.js';

describe('Prompt 归一化', () => {
  it('去掉首尾空白并过滤空项', () => {
    expect(normalizePrompts(['  什么是 LoRA？ ', '   ', ''])).toEqual([{ user: '什么是 LoRA？' }]);
  });

  it('支持带 system 的条目', () => {
    expect(normalizePrompts([{ user: '问题', system: ' 你是助手 ' }])).toEqual([{ user: '问题', system: '你是助手' }]);
  });

  it('全空时抛错，不创建空任务', () => {
    expect(() => normalizePrompts([])).toThrow(/至少填写一个 Prompt/);
    expect(() => normalizePrompts(['   '])).toThrow(/不能为空/);
  });

  it('超过 8 个直接拒绝（避免一次跑太久）', () => {
    expect(() => normalizePrompts(Array.from({ length: 9 }, (_, i) => `p${i}`))).toThrow(/最多 8 个/);
  });
});

describe('对比进度映射', () => {
  it('阶段单调不减且 done=100', () => {
    const stages = ['start', 'tokenizer_loaded', 'base_loaded', 'adapter_loaded', 'done'];
    const values = stages.map((s) => compareStageProgress(s));
    for (let i = 1; i < values.length; i += 1) expect(values[i]!).toBeGreaterThanOrEqual(values[i - 1]!);
    expect(values.at(-1)).toBe(100);
  });

  it('adapter 生成阶段比基座阶段更靠后', () => {
    expect(compareStageProgress('generated', 'adapter')).toBeGreaterThan(compareStageProgress('generated', 'base'));
  });

  it('未知阶段返回 0', () => {
    expect(compareStageProgress('mystery')).toBe(0);
  });
});
