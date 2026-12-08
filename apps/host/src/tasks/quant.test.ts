import { describe, expect, it } from 'vitest';
import { describeQuant, fingerprintSource, normalizeQuant, quantForFingerprint } from './quant.js';

describe('量化参数归一化', () => {
  it('lora 不携带量化配置（避免配置写着 4bit、实际按 bf16 训练）', () => {
    expect(normalizeQuant('lora', { quantType: 'nf4' })).toBeNull();
    expect(normalizeQuant('lora')).toBeNull();
  });

  it('qlora 缺省为 nf4 + double quant + bfloat16', () => {
    expect(normalizeQuant('qlora', undefined)).toEqual({
      quantType: 'nf4',
      doubleQuant: true,
      computeDtype: 'bfloat16',
    });
  });

  it('保留用户显式选择', () => {
    expect(normalizeQuant('qlora', { quantType: 'fp4', doubleQuant: false, computeDtype: 'float16' })).toEqual({
      quantType: 'fp4',
      doubleQuant: false,
      computeDtype: 'float16',
    });
  });

  it('非法取值直接报错，不做静默兜底', () => {
    expect(() => normalizeQuant('qlora', { quantType: 'int3' })).toThrow(/量化类型不支持/);
    expect(() => normalizeQuant('qlora', { computeDtype: 'fp8' })).toThrow(/计算精度不支持/);
  });

  it('doubleQuant 显式 false 不会被默认值覆盖', () => {
    expect(normalizeQuant('qlora', { doubleQuant: false })?.doubleQuant).toBe(false);
  });
});

describe('配置指纹', () => {
  const base = {
    modelId: 'mdl_1',
    datasetVersionId: 'dsv_1',
    method: 'qlora',
    base: { epochs: 1, batchSize: 2 },
    lora: { rank: 8, alpha: 16 },
  };

  it('量化类型不同 → 指纹不同（否则 nf4/fp4 共用一条配置）', () => {
    const nf4 = fingerprintSource({ ...base, quant: { quantType: 'nf4', doubleQuant: true, computeDtype: 'bfloat16' } });
    const fp4 = fingerprintSource({ ...base, quant: { quantType: 'fp4', doubleQuant: true, computeDtype: 'bfloat16' } });
    expect(nf4).not.toBe(fp4);
  });

  it('double quant 开关不同 → 指纹不同', () => {
    const on = fingerprintSource({ ...base, quant: { quantType: 'nf4', doubleQuant: true, computeDtype: 'bfloat16' } });
    const off = fingerprintSource({ ...base, quant: { quantType: 'nf4', doubleQuant: false, computeDtype: 'bfloat16' } });
    expect(on).not.toBe(off);
  });

  it('相同输入 → 指纹稳定（顺序不应漂移）', () => {
    const q = { quantType: 'nf4' as const, doubleQuant: true, computeDtype: 'bfloat16' as const };
    expect(fingerprintSource({ ...base, quant: q })).toBe(fingerprintSource({ ...base, quant: q }));
  });

  it('lora 与 qlora 不会互相碰撞', () => {
    const lora = fingerprintSource({ ...base, method: 'lora', quant: null });
    const qlora = fingerprintSource({ ...base, quant: { quantType: 'nf4', doubleQuant: true, computeDtype: 'bfloat16' } });
    expect(lora).not.toBe(qlora);
  });

  it('quantForFingerprint 返回副本，不共享引用', () => {
    const q = { quantType: 'nf4' as const, doubleQuant: true, computeDtype: 'bfloat16' as const };
    const copy = quantForFingerprint(q);
    expect(copy).toEqual(q);
    expect(copy).not.toBe(q);
  });
});

describe('可读描述', () => {
  it('未量化与 4bit 描述可区分', () => {
    expect(describeQuant(null)).toContain('未量化');
    expect(describeQuant({ quantType: 'nf4', doubleQuant: true, computeDtype: 'bfloat16' })).toBe(
      '4bit NF4 + double quant · compute bfloat16',
    );
    expect(describeQuant({ quantType: 'fp4', doubleQuant: false, computeDtype: 'float16' })).toBe(
      '4bit FP4 · compute float16',
    );
  });
});
