import type { ProbeReport, RuntimeDTO } from '@ft/protocol';
import { createLogger } from '../logger.js';
import type { RuntimeProbe, RuntimeProvider } from './types.js';
import { WindowsProvider } from './windows.js';
import { WslProvider, isDistroUsable } from './wsl.js';
import { mapLimit } from '../util/ps.js';

const log = createLogger('providers');

export class ProviderRegistry {
  private providers = new Map<string, RuntimeProvider>();
  private runtimeProbes = new Map<string, RuntimeProbe>();

  refresh(probe: ProbeReport): RuntimeProvider[] {
    this.providers.clear();
    this.runtimeProbes.clear();

    const hostIsWindows = probe.os.value?.platform === 'windows-native';
    const win = new WindowsProvider(
      hostIsWindows,
      hostIsWindows ? undefined : `宿主不是 Windows（${probe.os.detail ?? '未知'}）`,
    );
    this.providers.set(win.id, win);

    const wslItem = probe.wsl.available;
    const distros = wslItem.status === 'installed' ? (wslItem.value?.distros ?? []) : [];
    if (distros.length === 0) {
      // 保留占位以便 UI 解释"为什么没有 WSL 选项"
      const placeholder = new WslProvider(
        { name: 'none', isDefault: false, version: null, state: 'NotInstalled' },
        false,
        wslItem.detail ?? 'WSL 不可用',
      );
      this.providers.set('rt_wsl:none', placeholder);
    } else {
      for (const d of distros) {
        const usability = isDistroUsable(d);
        const p = new WslProvider(d, usability.usable, usability.reason);
        this.providers.set(p.id, p);
      }
    }

    log.info('providers refreshed', { count: this.providers.size, distros: distros.length });
    return this.list();
  }

  /**
   * 在各自 runtime 内部真实探测工具链。
   * WSL 必须在发行版里探测 —— 复用宿主结果会导致"能力矩阵撒谎"。
   */
  async probeRuntimes(probe: ProbeReport, only?: string[]): Promise<void> {
    const targets = this.listAvailable().filter((p) => !only || only.includes(p.id));
    const results = await mapLimit(targets, 2, async (provider) => {
      try {
        const rp = await provider.probeRuntime(probe);
        return { id: provider.id, rp };
      } catch (e) {
        log.warn('runtime probe failed', { id: provider.id, error: (e as Error).message });
        return { id: provider.id, rp: null };
      }
    });
    for (const r of results) {
      if (r.rp) this.runtimeProbes.set(r.id, r.rp);
    }
    log.info('runtime probes done', { count: this.runtimeProbes.size });
  }

  /**
   * 用户显式指定发行版名时即时创建 Provider。
   * 场景：wsl.exe 不可调用导致自动枚举失败，但发行版确实存在（可用 UNC 读取其文件系统验证）。
   */
  ensureWsl(distroName: string, note = '由用户显式指定'): RuntimeProvider {
    const id = `rt_wsl:${distroName}`;
    const existing = this.providers.get(id);
    if (existing) return existing;
    const provider = new WslProvider({ name: distroName, isDefault: false, version: 2, state: 'Unknown' }, true, note);
    this.providers.set(id, provider);
    log.warn('wsl provider registered manually', { id });
    return provider;
  }

  probeOf(id: string): RuntimeProbe | null {
    return this.runtimeProbes.get(id) ?? null;
  }

  allRuntimeProbes(): RuntimeProbe[] {
    return [...this.runtimeProbes.values()];
  }

  list(): RuntimeProvider[] {
    return [...this.providers.values()];
  }

  listAvailable(): RuntimeProvider[] {
    return this.list().filter((p) => p.available);
  }

  get(id: string): RuntimeProvider | undefined {
    return this.providers.get(id);
  }

  /**
   * 取 Provider；若已被环境/任务引用但当前未注册（如启动早期、或 wsl.exe 当时不可用），
   * 按 id 约定即时恢复，而不是直接抛"未知运行时"。
   */
  requireOrRestore(id: string): RuntimeProvider {
    const existing = this.providers.get(id);
    if (existing) return existing;
    if (id.startsWith('rt_wsl:')) {
      const distro = id.slice('rt_wsl:'.length);
      if (distro && distro !== 'none') return this.ensureWsl(distro, '由引用恢复');
    }
    throw new Error(`未知的运行时: ${id}`);
  }

  require(id: string): RuntimeProvider {
    const p = this.providers.get(id);
    if (!p) throw new Error(`未知的运行时: ${id}`);
    return p;
  }

  /** 默认运行时：优先 WSL（真实训练主路径），其次 Windows 原生。 */
  preferred(): RuntimeProvider | null {
    const available = this.listAvailable();
    return available.find((p) => p.kind === 'wsl') ?? available.find((p) => p.kind === 'windows-native') ?? null;
  }

  dtoList(probe: ProbeReport): RuntimeDTO[] {
    return this.list().map((p) => p.toDTO(p.capabilities(probe, this.probeOf(p.id))));
  }
}
