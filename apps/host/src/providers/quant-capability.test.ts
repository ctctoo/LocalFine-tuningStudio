import { describe, expect, it } from 'vitest';
import { bnb4bitCapability, packagesFromDeps } from './quant-capability.js';

describe('bitsandbytes 4bit 能力判定', () => {
  it('运行时不可用 → no，并带上不可用原因', () => {
    const r = bnb4bitCapability({
      usable: false,
      notUsableReason: 'wsl.exe 不可访问',
      probed: false,
      packages: null,
      cudaAvailable: null,
    });
    expect(r.level).toBe('no');
    expect(r.reason).toContain('wsl.exe');
  });

  it('尚未探测 → conditional（不知道就不能断言缺失）', () => {
    const r = bnb4bitCapability({ usable: true, probed: false, packages: null, cudaAvailable: null });
    expect(r.level).toBe('conditional');
    expect(r.reason).toContain('尚未完成运行时探测');
  });

  it('未安装 bitsandbytes → no，并说明原因', () => {
    const r = bnb4bitCapability({
      usable: true,
      probed: true,
      packages: [{ name: 'bitsandbytes', status: 'not_installed', version: null }],
      cudaAvailable: true,
    });
    expect(r.level).toBe('no');
    expect(r.reason).toContain('bitsandbytes');
  });

  it('装了 bnb 但 CUDA 不可用 → no（说明是 CUDA 而非缺包）', () => {
    const r = bnb4bitCapability({
      usable: true,
      probed: true,
      packages: [{ name: 'bitsandbytes', status: 'installed', version: '0.50.2' }],
      cudaAvailable: false,
    });
    expect(r.level).toBe('no');
    expect(r.reason).toContain('CUDA');
  });

  it('装了 bnb 且 CUDA 可用 → yes，并给出版本证据', () => {
    const r = bnb4bitCapability({
      usable: true,
      probed: true,
      packages: [{ name: 'bitsandbytes', status: 'installed', version: '0.50.2' }],
      cudaAvailable: true,
    });
    expect(r.level).toBe('yes');
    expect(r.evidence).toContain('0.50.2');
  });

  it('packages 缺省视为未安装，而不是崩溃', () => {
    const r = bnb4bitCapability({ usable: true, probed: true, packages: undefined, cudaAvailable: true });
    expect(r.level).toBe('no');
  });
});

describe('宿主依赖映射', () => {
  it('有版本号即 installed，null 即 not_installed', () => {
    expect(
      packagesFromDeps([
        { name: 'torch', installedVersion: '2.15.0' },
        { name: 'bitsandbytes', installedVersion: null },
      ]),
    ).toEqual([
      { name: 'torch', status: 'installed', version: '2.15.0' },
      { name: 'bitsandbytes', status: 'not_installed', version: null },
    ]);
  });

  it('空输入返回空数组', () => {
    expect(packagesFromDeps(undefined)).toEqual([]);
  });
});
