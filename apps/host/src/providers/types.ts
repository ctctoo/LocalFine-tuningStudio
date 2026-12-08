import type { ChildProcess } from 'node:child_process';
import type {
  CapabilityMatrix,
  ProbeReport,
  RuntimeDTO,
  RuntimeKind,
  RuntimeProbeDTO,
  RuntimeToolDTO,
} from '@ft/protocol';
import type { ExecResult } from '../util/exec.js';

export interface ExecSpec {
  command: string;
  args: string[];
  cwd?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  input?: string;
}

export interface SpawnSpec {
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
}

/** runtime 内的工具/依赖探测结果：结构与协议 DTO 共用，避免前后端漂移 */
export type RuntimeTool = RuntimeToolDTO;
export type RuntimeProbe = RuntimeProbeDTO;

/**
 * 文件系统操作必须经 Provider：
 * WSL 环境位于发行版内部，宿主 fs 看不到（落到 /mnt 会让训练 I/O 走 9p，性能明显变差）。
 */
export interface RuntimeFs {
  exists(target: string): Promise<boolean>;
  isDirEmpty(target: string): Promise<boolean | null>;
  mkdirp(target: string): Promise<void>;
  remove(target: string): Promise<void>;
  readText(target: string, maxBytes?: number): Promise<string | null>;
  list(target: string): Promise<string[]>;
}

/**
 * 运行环境抽象。Windows 与 WSL 的差异（路径、命令前缀、进程模型、文件系统）
 * 全部收敛在实现内部，上层只依赖本接口。
 */
export interface RuntimeProvider extends RuntimeFs {
  readonly id: string;
  readonly kind: RuntimeKind;
  readonly label: string;
  readonly available: boolean;
  readonly detail?: string;
  readonly distro: string | null;

  exec(spec: ExecSpec): Promise<ExecResult>;
  spawn(spec: SpawnSpec): ChildProcess;

  /** 在 runtime 内部真实探测工具链（WSL 必须在发行版里探测，不能复用宿主结果） */
  probeRuntime(hostProbe: ProbeReport): Promise<RuntimeProbe>;

  /** runtime 路径 → 宿主路径；不可映射时返回 null（禁止伪造） */
  toHostPath(runtimePath: string): string | null;
  /**
   * runtime 路径 → 宿主可直接读的路径。
   * WSL 用 \\wsl.localhost\<distro>\... 走 9p 只读访问，用于**不执行**任何命令的静态检查；
   * 与 toHostPath 的区别：后者只接受 /mnt/<盘> 这类真正可逆的路径。
   */
  toFsPath(runtimePath: string): string | null;
  /** 宿主路径 → runtime 路径；不可映射时返回 null */
  toRuntimePath(hostPath: string): string | null;

  capabilities(probe: ProbeReport, runtimeProbe: RuntimeProbe | null): CapabilityMatrix;
  toDTO(capabilityMatrix: CapabilityMatrix | null): RuntimeDTO;

  /** runtime 内的 venv python 可执行文件路径 */
  venvPython(rootPath: string): string;
  /** 环境根目录：WSL 落在发行版 home 下，Windows 落在数据目录 */
  defaultEnvRoot(envsRootAmbient: string, home: string | null, name: string): string;
}

/** capability 计算公共骨架：平台差异只在具体判定上。 */
export function buildMatrix(
  runtimeId: string,
  entries: {
    id: CapabilityMatrix['capabilities'][number]['id'];
    level: 'yes' | 'conditional' | 'no';
    reason?: string;
    evidence?: string;
  }[],
): CapabilityMatrix {
  return {
    runtimeId,
    computedAt: new Date().toISOString(),
    capabilities: entries.map((e) => ({ ...e })),
  };
}

export function emptyRuntimeProbe(runtimeId: string, distro: string | null, reason: string): RuntimeProbe {
  return {
    runtimeId,
    probedAt: new Date().toISOString(),
    distro,
    status: 'failed',
    failureReason: reason,
    pythons: [],
    uv: { name: 'uv', status: 'inaccessible', version: null, detail: reason },
    pip: { name: 'pip', status: 'inaccessible', version: null, detail: reason },
    torch: {
      name: 'torch',
      status: 'inaccessible',
      version: null,
      cudaAvailable: null,
      cudaVersion: null,
      detail: reason,
    },
    engines: [],
    gpu: null,
    home: null,
    warnings: [reason],
  };
}
