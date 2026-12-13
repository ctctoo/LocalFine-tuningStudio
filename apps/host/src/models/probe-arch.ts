import fs from 'node:fs';
import path from 'node:path';
import type { RuntimeProvider } from '../providers/types.js';
import { createLogger } from '../logger.js';

const log = createLogger('probe-arch');

export interface ArchProbe {
  /** 探测本身是否成功执行（false 不代表不能训练，只代表没拿到答案） */
  ok: boolean;
  /** null = 未得出结论 */
  supported: boolean | null;
  configClass: string | null;
  causalClass: string | null;
  modelType: string | null;
  transformers: string | null;
  reason?: string;
  detail?: string;
}

const PREFIX = '[PROBE] ';

/**
 * 问 transformers 自己：AutoModelForCausalLM 能不能映射这个架构。
 * 只读 config（几百毫秒），不加载权重，因此可以在训练启动前无条件跑一次。
 */
export async function probeArchitecture(
  provider: RuntimeProvider,
  python: string,
  workerDir: string,
  modelRuntimePath: string,
): Promise<ArchProbe> {
  const scriptHost = path.join(workerDir, 'tools', 'probe_arch.py');
  if (!fs.existsSync(scriptHost)) {
    return { ok: false, supported: null, configClass: null, causalClass: null, modelType: null, transformers: null, reason: `缺少探测脚本: ${scriptHost}` };
  }
  const script = provider.toRuntimePath(scriptHost);
  if (!script) {
    return { ok: false, supported: null, configClass: null, causalClass: null, modelType: null, transformers: null, reason: '脚本路径无法映射到运行时' };
  }

  let result;
  try {
    result = await provider.exec({
      command: python,
      args: [script, modelRuntimePath],
      timeoutMs: 90_000,
    });
  } catch (e) {
    return { ok: false, supported: null, configClass: null, causalClass: null, modelType: null, transformers: null, reason: `探测执行失败: ${(e as Error).message}` };
  }

  const line = result.stdout.split('\n').map((l) => l.trim()).find((l) => l.startsWith(PREFIX));
  if (!line) {
    return {
      ok: false,
      supported: null,
      configClass: null,
      causalClass: null,
      modelType: null,
      transformers: null,
      reason: '探测无输出',
      detail: (result.stderr || result.stdout || '').trim().slice(0, 300),
    };
  }

  try {
    const raw = JSON.parse(line.slice(PREFIX.length)) as Partial<ArchProbe>;
    const probe: ArchProbe = {
      ok: raw.ok === true,
      supported: typeof raw.supported === 'boolean' ? raw.supported : null,
      configClass: typeof raw.configClass === 'string' ? raw.configClass : null,
      causalClass: typeof raw.causalClass === 'string' ? raw.causalClass : null,
      modelType: typeof raw.modelType === 'string' ? raw.modelType : null,
      transformers: typeof raw.transformers === 'string' ? raw.transformers : null,
      ...(typeof raw.reason === 'string' ? { reason: raw.reason } : {}),
      ...(typeof raw.detail === 'string' ? { detail: raw.detail } : {}),
    };
    log.info('arch probe', {
      configClass: probe.configClass,
      causalClass: probe.causalClass,
      supported: probe.supported,
      transformers: probe.transformers,
    });
    return probe;
  } catch (e) {
    return { ok: false, supported: null, configClass: null, causalClass: null, modelType: null, transformers: null, reason: `探测输出无法解析: ${(e as Error).message}` };
  }
}

/** 给用户看的一句话结论。 */
export function describeProbe(probe: ArchProbe): string {
  if (!probe.ok) return `未取得结论（${probe.reason ?? '未知原因'}）`;
  if (probe.supported) {
    return `AutoModelForCausalLM → ${probe.causalClass ?? '?'}（transformers ${probe.transformers ?? '?'}）`;
  }
  return `AutoModelForCausalLM 无法加载该架构（config 类 ${probe.configClass ?? '?'}）`;
}
