import { describe, expect, it } from 'vitest';
import { buildWslArgs, isDistroUsable, isReversibleWslPath, winPathToWsl, wslPathToWin, WslProvider } from './wsl.js';
import { parseWslList } from '../probes/wsl.js';
import { matchCudaVersion } from '../probes/gpu.js';

describe('Windows ↔ WSL 路径映射', () => {
  it('盘符路径转 /mnt', () => {
    expect(winPathToWsl('D:\\dev\\data\\a.jsonl')).toBe('/mnt/d/dev/data/a.jsonl');
    expect(winPathToWsl('C:/Users/x')).toBe('/mnt/c/Users/x');
    expect(winPathToWsl('D:\\')).toBe('/mnt/d');
  });

  it('不可映射的输入返回 null 而非猜测', () => {
    expect(winPathToWsl('\\\\server\\share\\x')).toBeNull();
    expect(winPathToWsl('relative/path')).toBeNull();
    expect(winPathToWsl('')).toBeNull();
  });

  it('/mnt 可逆映射回盘符', () => {
    expect(wslPathToWin('/mnt/d/dev/data/a.jsonl')).toBe('D:\\dev\\data\\a.jsonl');
    expect(wslPathToWin('/mnt/c')).toBe('C:\\');
  });

  it('WSL 内部路径无 Windows 等价路径', () => {
    expect(wslPathToWin('/home/user/data')).toBeNull();
    expect(isReversibleWslPath('/home/user/data')).toBe(false);
  });
});

describe('parseWslList', () => {
  const sample = [
    '  NAME            STATE           VERSION',
    '* Ubuntu-22.04    Running         2',
    '  Debian          Stopped         1',
    '',
  ].join('\n');

  it('解析默认标记、状态与版本', () => {
    const distros = parseWslList(sample);
    expect(distros).toHaveLength(2);
    expect(distros[0]).toMatchObject({ name: 'Ubuntu-22.04', isDefault: true, version: 2, state: 'Running' });
    expect(distros[1]).toMatchObject({ name: 'Debian', isDefault: false, version: 1, state: 'Stopped' });
  });

  it('忽略表头与提示行', () => {
    expect(parseWslList('Windows Subsystem for Linux has no installed distributions.\n')).toHaveLength(0);
  });
});

describe('matchCudaVersion', () => {
  it('兼容新旧驱动输出格式', () => {
    expect(matchCudaVersion('| NVIDIA-SMI 550.54   Driver Version: 550.54   CUDA Version: 12.4 |')).toBe('12.4');
    expect(matchCudaVersion('| NVIDIA-SMI 621.40   KMD Version: 621.40   CUDA UMD Version: 13.5 |')).toBe('13.5');
    expect(matchCudaVersion('no cuda here')).toBeNull();
  });
});

describe('wsl.exe 参数构造', () => {
  it('带 cwd 时使用 --cd，且不经过 shell', () => {
    expect(buildWslArgs('Ubuntu-22.04', 'python3', ['-V'], '/mnt/d/work')).toEqual([
      '-d',
      'Ubuntu-22.04',
      '--cd',
      '/mnt/d/work',
      '--',
      'python3',
      '-V',
    ]);
  });

  it('无 cwd 时不注入 --cd', () => {
    expect(buildWslArgs('Debian', 'nvidia-smi', ['-L'])).toEqual(['-d', 'Debian', '--', 'nvidia-smi', '-L']);
  });

  it('宿主路径作为 cwd 时忽略（不能把 Windows 路径传给 --cd）', () => {
    const winPath = ['D:', 'work'].join(String.fromCharCode(92));
    expect(buildWslArgs('Debian', 'ls', [], winPath)).toEqual(['-d', 'Debian', '--', 'ls']);
  });
});

describe('发行版可用性判定', () => {
  const base = { name: 'Ubuntu', isDefault: true, state: 'Stopped' };

  it('WSL2 停止态仍可用（wsl.exe 会自动启动）', () => {
    expect(isDistroUsable({ ...base, version: 2 })).toEqual({ usable: true });
  });

  it('WSL1 不可用', () => {
    expect(isDistroUsable({ ...base, version: 1 }).usable).toBe(false);
  });

  it('安装中不可用', () => {
    expect(isDistroUsable({ ...base, version: 2, state: 'Installing' }).usable).toBe(false);
  });

  it('版本未知不可用', () => {
    expect(isDistroUsable({ ...base, version: null }).usable).toBe(false);
  });
});

describe('toFsPath（UNC 静态读取）', () => {
  const provider = new WslProvider({ name: 'Ubuntu', isDefault: true, version: 2, state: 'Stopped' }, true);

  it('/home 路径映射为 UNC（两个前导反斜杠）', () => {
    const p = provider.toFsPath('/home/chan/pytorch');
    expect(p).toBe('\\\\wsl.localhost\\Ubuntu\\home\\chan\\pytorch');
    expect(p?.startsWith('\\\\')).toBe(true);
  });

  it('/mnt/d 走盘符直读，不经过 UNC', () => {
    const p = provider.toFsPath('/mnt/d/work/a.jsonl');
    expect(p?.startsWith('D:')).toBe(true);
    expect(p?.endsWith('a.jsonl')).toBe(true);
    expect(p).not.toContain('wsl.localhost');
  });

  it('相对路径返回 null', () => {
    expect(provider.toFsPath('relative/path')).toBeNull();
  });
});
