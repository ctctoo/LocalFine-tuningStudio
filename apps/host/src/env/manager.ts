import fs from 'node:fs';
import path from 'node:path';
import type { EnvironmentDTO } from '@ft/protocol';
import { FtError, parseMajorMinor } from '@ft/protocol';
import type { Db } from '../store/driver.js';
import { environmentRepo, type EnvironmentRow, toEnvironmentDTO } from '../store/repos.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { RuntimeProvider, RuntimeProbe } from '../providers/types.js';
import type { ProbeService } from '../probes/index.js';
import type { AppPaths } from '../util/paths.js';
import { createLogger } from '../logger.js';
import { tail } from '../util/exec.js';
import { inspectEnvironmentFiles, type FsEnvInspection } from './inspect-fs.js';

const log = createLogger('env');

export interface VerifyCheck {
  name: string;
  status: 'ok' | 'missing' | 'broken' | 'skipped';
  detail?: string;
  version?: string | null;
}

export interface VerifyResult {
  environmentId: string;
  healthy: boolean;
  pythonPath: string;
  pythonVersion: string | null;
  checks: VerifyCheck[];
  checkedAt: string;
}

export interface CreateEnvInput {
  runtimeId: string;
  name: string;
  pythonVersion?: string;
  manager?: 'uv' | 'venv';
  packages?: string[];
}

const REQUIRED_TRAIN_DEPS = ['torch', 'transformers', 'peft', 'accelerate'];
const OPTIONAL_TRAIN_DEPS = ['bitsandbytes', 'llamafactory'];
const NAME_RE = /^[A-Za-z0-9._-]{2,40}$/;

const PY_PACKAGE_SCRIPT =
  'import json,sys\nimport importlib.metadata as md\ntry:\n print(json.dumps({"v":md.version(sys.argv[1])}))\nexcept Exception:\n print(json.dumps({"v":None}))';

/**
 * 环境管理。
 * 关键约束：所有文件系统操作与命令执行都必须经 Provider——
 * WSL 环境在发行版内部，宿主 fs 不可见；用宿主 fs 判断"目录是否存在"会得出错误结论。
 */
export class EnvironmentManager {
  constructor(
    private readonly db: Db,
    private readonly providers: ProviderRegistry,
    private readonly probes: ProbeService,
    private readonly paths: AppPaths,
    private readonly emit: (event: string, payload: unknown) => void = () => {},
  ) {}

  list(): EnvironmentDTO[] {
    return environmentRepo.list(this.db).map(toEnvironmentDTO);
  }

  get(id: string): EnvironmentDTO | null {
    const row = environmentRepo.get(this.db, id);
    return row ? toEnvironmentDTO(row) : null;
  }

  /**
   * 接入已有环境（不创建、不复制）。
   * 适用场景：用户机器上早就有装好 torch 的 venv/conda 目录，强行新建一个既慢又容易冲突。
   * 传入的可以是环境根，也可以是包含 .venv 的项目目录。
   */
  async attach(input: { runtimeId: string; path: string; name?: string }): Promise<EnvironmentDTO> {
    const provider = this.providers.get(input.runtimeId);
    if (!provider) throw new FtError('FT_E1103', `未知运行时: ${input.runtimeId}`);
    if (!provider.available) {
      throw new FtError(provider.kind === 'wsl' ? 'FT_E1201' : 'FT_E1101', `运行时不可用: ${provider.label}`, provider.detail);
    }

    const runtimePath = this.normalizeRuntimePath(provider, input.path);
    const rootPath = await this.resolveEnvRoot(provider, runtimePath);
    const inspection = inspectEnvironmentFiles(provider, rootPath);
    if (!inspection.pythonExists) {
      throw new FtError(
        'FT_E1101',
        '目标目录不是可用的虚拟环境',
        `${rootPath}${inspection.warnings.length ? `；${inspection.warnings.join('；')}` : ''}`,
      );
    }

    const name = (input.name?.trim() || path.posix.basename(rootPath)).replace(/[^A-Za-z0-9._-]/g, '-');
    if (!NAME_RE.test(name)) throw new FtError('FT_E1103', `环境名非法: ${name}`);

    const existing = environmentRepo.list(this.db).find((r) => r.runtime_id === provider.id && r.root_path === rootPath);
    if (existing) return toEnvironmentDTO(existing);

    const row = environmentRepo.create(this.db, {
      runtimeId: provider.id,
      name,
      rootPath,
      hostPath: provider.toHostPath(rootPath),
      pythonVersion: inspection.pythonVersion,
      manager: 'external',
      status: 'ready',
      deps: {
        ...inspection.packages,
        ...(inspection.torchCuda ? { 'torch.cuda': inspection.torchCuda } : {}),
        ...(inspection.uvVersion ? { uv: inspection.uvVersion } : {}),
      },
    });
    this.emit('env_created', { environment: toEnvironmentDTO(row) });

    await this.verify(row.id);
    const finalRow = environmentRepo.get(this.db, row.id);
    if (!finalRow) throw new FtError('FT_E1103', '环境写入后读取失败');
    return toEnvironmentDTO(finalRow);
  }

  /** 接受 /home/x、\\wsl.localhost\Distro\home\x、D://x 三种写法，统一为 runtime 路径。 */
  private normalizeRuntimePath(provider: RuntimeProvider, raw: string): string {
    const input = raw.trim().replace(/^"|"$/g, '');
    if (input.startsWith('/')) return input.replace(/\/+$/, '') || '/';

    const unc = input.match(/^\\\\wsl\.(?:localhost|\$)\\([^\\]+)\\(.*)$/i);
    if (unc && unc[2]) return '/' + unc[2].replace(/\\/g, '/');

    const mapped = provider.toRuntimePath(input);
    if (!mapped) throw new FtError('FT_E1203', `无法把该路径映射到运行时: ${input}`);
    return mapped.replace(/\/+$/, '');
  }

  /** 若给的是项目目录且含 .venv，则使用 .venv。 */
  private async resolveEnvRoot(provider: RuntimeProvider, runtimePath: string): Promise<string> {
    if (this.fsExists(provider, `${runtimePath}/pyvenv.cfg`)) return runtimePath;
    const nested = `${runtimePath}/.venv`;
    if (this.fsExists(provider, `${nested}/pyvenv.cfg`)) return nested;
    // 没有 pyvenv.cfg 但确实有解释器（conda 等），也接受
    if (this.fsExists(provider, provider.venvPython(runtimePath))) return runtimePath;
    return runtimePath;
  }

  /** 只读判断：走 toFsPath（WSL → UNC），不需要在运行时内执行命令。 */
  private fsExists(provider: RuntimeProvider, runtimePath: string): boolean {
    const p = provider.toFsPath(runtimePath);
    if (!p) return false;
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  }

  async create(input: CreateEnvInput): Promise<EnvironmentDTO> {
    if (!NAME_RE.test(input.name)) {
      throw new FtError('FT_E1103', `环境名非法: ${input.name}`, '仅允许字母、数字、点、下划线与连字符，长度 2-40');
    }
    const provider = this.providers.get(input.runtimeId);
    if (!provider) throw new FtError('FT_E1103', `未知运行时: ${input.runtimeId}`);
    if (!provider.available) {
      throw new FtError(
        provider.kind === 'wsl' ? 'FT_E1201' : 'FT_E1101',
        `运行时不可用: ${provider.label}`,
        provider.detail,
      );
    }

    const runtimeProbe = await this.ensureRuntimeProbe(provider);
    const existing = environmentRepo.list(this.db).find((r) => r.runtime_id === provider.id && r.name === input.name);
    if (existing) throw new FtError('FT_E1103', `同一运行时下环境名已存在: ${input.name}`);

    const rootPath = provider.defaultEnvRoot(this.paths.envsDir, runtimeProbe.home, input.name);
    const hostPath = provider.toHostPath(rootPath);

    const row = environmentRepo.create(this.db, {
      runtimeId: provider.id,
      name: input.name,
      rootPath,
      hostPath,
      pythonVersion: input.pythonVersion ?? null,
      manager: input.manager ?? 'uv',
      status: 'creating',
    });
    this.emit('env_created', { environment: toEnvironmentDTO(row) });

    try {
      await this.provision(provider, runtimeProbe, row, input);
    } catch (e) {
      environmentRepo.update(this.db, row.id, { status: 'broken' });
      const detail = e instanceof FtError ? e.detail : (e as Error).message;
      this.emit('env_progress', { environmentId: row.id, phase: 'failed', detail });
      throw e instanceof FtError ? e : new FtError('FT_E1103', `环境创建失败: ${(e as Error).message}`);
    }

    await this.verify(row.id);
    const finalRow = environmentRepo.get(this.db, row.id);
    if (!finalRow) throw new FtError('FT_E1103', '环境写入后读取失败');
    return toEnvironmentDTO(finalRow);
  }

  private async ensureRuntimeProbe(provider: RuntimeProvider): Promise<RuntimeProbe> {
    const cached = this.providers.probeOf(provider.id);
    if (cached) return cached;
    const hostProbe = this.probes.current;
    if (!hostProbe) throw new FtError('FT_E1103', '尚未完成系统探测，无法创建环境');
    const probed = await provider.probeRuntime(hostProbe);
    return probed;
  }

  private async provision(
    provider: RuntimeProvider,
    runtimeProbe: RuntimeProbe,
    row: EnvironmentRow,
    input: CreateEnvInput,
  ): Promise<void> {
    const step = (phase: string, detail: string) => {
      log.info('env create step', { id: row.id, phase, detail });
      this.emit('env_progress', { environmentId: row.id, phase, detail });
    };

    // 1. 目录占用检查（经 Provider，避免宿主 fs 看到不存在的路径）
    const empty = await provider.isDirEmpty(row.root_path);
    if (empty === false) {
      throw new FtError('FT_E1103', `目标目录已存在且非空: ${row.root_path}`, '请换一个环境名或先删除该目录');
    }
    if (empty === null) {
      log.warn('无法判断目录是否为空，继续创建', { path: row.root_path });
    }

    // 2. 选择创建方式
    const wantUv = (input.manager ?? 'uv') === 'uv' && runtimeProbe.uv.status === 'installed';
    if ((input.manager ?? 'uv') === 'uv' && runtimeProbe.uv.status !== 'installed') {
      step('fallback', `uv 不可用（${runtimeProbe.uv.detail ?? '未安装'}），降级为 python -m venv`);
    }

    if (wantUv) {
      const uvCmd = runtimeProbe.uv.path ?? 'uv';
      step('uv', `使用 uv 创建虚拟环境: ${row.root_path}`);
      const args = ['venv', row.root_path];
      if (input.pythonVersion) args.push('--python', input.pythonVersion);
      const r = await provider.exec({ command: uvCmd, args, timeoutMs: 600_000 });
      if (r.exitCode !== 0) {
        throw new FtError('FT_E1103', `uv venv 失败（exit=${r.exitCode}）`, tail(r.stderr || r.stdout, 800));
      }
    } else {
      const python = await this.pickPython(provider, runtimeProbe, input.pythonVersion);
      step('venv', `使用 ${python} -m venv 创建虚拟环境: ${row.root_path}`);
      const r = await provider.exec({ command: python, args: ['-m', 'venv', row.root_path], timeoutMs: 600_000 });
      if (r.exitCode !== 0) {
        throw new FtError(
          'FT_E1103',
          `python -m venv 失败（exit=${r.exitCode}）`,
          tail(r.stderr || r.stdout, 800),
        );
      }
    }

    // 3. 校验解释器真实可用（不因 exitCode=0 就假定成功）
    const py = provider.venvPython(row.root_path);
    const check = await provider.exec({
      command: py,
      args: ['-c', 'import sys;print(sys.version.split()[0])'],
      timeoutMs: 60_000,
    });
    if (check.exitCode !== 0 || !check.stdout.trim()) {
      throw new FtError('FT_E1103', '虚拟环境创建后解释器不可执行', tail(check.stderr, 800));
    }
    const version = check.stdout.trim();
    environmentRepo.update(this.db, row.id, {
      python_version: version,
      status: 'ready',
      manager: wantUv ? 'uv' : 'venv',
    });
    step('ready', `环境就绪，Python ${version}`);

    if (input.packages && input.packages.length > 0) {
      await this.installPackages(row.id, input.packages);
    }
  }

  /** 解释器选择：只认 runtime 内真实探测到的解释器，不猜测路径。 */
  private async pickPython(
    provider: RuntimeProvider,
    runtimeProbe: RuntimeProbe,
    want?: string,
  ): Promise<string> {
    const list = runtimeProbe.pythons ?? [];
    if (want) {
      const wantMm = parseMajorMinor(want);
      const match = list.find((p) => (wantMm ? p.majorMinor === `${wantMm[0]}.${wantMm[1]}` : p.version === want));
      if (match) return match.path;
      throw new FtError(
        'FT_E1101',
        `运行时内未找到 Python ${want}`,
        `已发现: ${list.map((p) => p.version).join(', ') || '无'}`,
      );
    }
    const best = list[0];
    if (!best) {
      throw new FtError(
        provider.kind === 'wsl' ? 'FT_E1201' : 'FT_E1101',
        '运行时内未发现可用的 Python 解释器',
        '请先安装 Python 3.10-3.12',
      );
    }
    return best.path;
  }

  async installPackages(id: string, packages: string[]): Promise<VerifyResult> {
    if (packages.length === 0) return this.verify(id);
    const { provider, row } = this.resolve(id);
    const runtimeProbe = await this.ensureRuntimeProbe(provider);
    const py = provider.venvPython(row.root_path);

    environmentRepo.update(this.db, id, { status: 'installing' });
    this.emit('env_progress', { environmentId: id, phase: 'install', detail: `安装依赖: ${packages.join(' ')}` });

    const useUv = runtimeProbe.uv.status === 'installed';
    const r = useUv
      ? await provider.exec({
          command: runtimeProbe.uv.path ?? 'uv',
          args: ['pip', 'install', '--python', py, ...packages],
          timeoutMs: 3_600_000,
        })
      : await provider.exec({
          command: py,
          args: ['-m', 'pip', 'install', '--upgrade', ...packages],
          timeoutMs: 3_600_000,
        });

    if (r.exitCode !== 0) {
      environmentRepo.update(this.db, id, { status: 'broken' });
      throw new FtError('FT_E1104', `依赖安装失败（exit=${r.exitCode}）`, tail(r.stderr || r.stdout, 1500));
    }
    environmentRepo.update(this.db, id, { status: 'ready' });
    this.emit('env_progress', { environmentId: id, phase: 'installed', detail: `完成: ${packages.join(' ')}` });
    return this.verify(id);
  }

  async verify(id: string): Promise<VerifyResult> {
    const { provider, row } = this.resolve(id);
    const py = provider.venvPython(row.root_path);
    const checks: VerifyCheck[] = [];

    const probeVer = await provider.exec({
      command: py,
      args: ['-c', 'import sys,json;print(json.dumps({"v":sys.version.split()[0]}))'],
      timeoutMs: 60_000,
    });
    let pythonVersion: string | null = null;
    if (probeVer.exitCode === 0 && probeVer.stdout.trim()) {
      try {
        pythonVersion = (JSON.parse(probeVer.stdout.trim()) as { v: string }).v;
      } catch {
        pythonVersion = null;
      }
      if (pythonVersion) checks.push({ name: 'python', status: 'ok', version: pythonVersion });
    }

    // 执行式校验失败时的降级：读文件系统拿真实版本，但明确标注"未执行"
    if (!pythonVersion) {
      const fsInfo = inspectEnvironmentFiles(provider, row.root_path);
      if (fsInfo.pythonExists) {
        checks.push({
          name: 'python',
          status: 'ok',
          version: fsInfo.pythonVersion,
          detail: '静态检查（未能执行解释器）',
        });
        checks.push({
          name: 'exec',
          status: 'skipped',
          detail: '当前无法在运行时内执行命令，执行式校验已跳过',
        });
        const deps: Record<string, string | null> = { ...fsInfo.packages };
        if (fsInfo.torchCuda) deps['torch.cuda'] = fsInfo.torchCuda;
        if (fsInfo.uvVersion) deps['uv'] = fsInfo.uvVersion;

        const torchVer = fsInfo.packages['torch'] ?? null;
        checks.push(
          torchVer
            ? { name: 'torch', status: 'ok', version: torchVer }
            : { name: 'torch', status: 'missing', detail: '训练必需依赖未安装' },
        );
        checks.push(
          fsInfo.torchCuda
            ? { name: 'torch.cuda', status: 'ok', version: fsInfo.torchCuda, detail: 'wheel 编译版本' }
            : { name: 'torch.cuda', status: 'skipped', detail: '静态检查无法判定 CUDA 是否可用' },
        );
        for (const dep of REQUIRED_TRAIN_DEPS.filter((d) => d !== 'torch')) {
          const v = fsInfo.packages[dep] ?? null;
          checks.push(v ? { name: dep, status: 'ok', version: v } : { name: dep, status: 'missing', detail: '训练必需依赖未安装' });
        }
        for (const dep of OPTIONAL_TRAIN_DEPS) {
          const v = fsInfo.packages[dep] ?? null;
          checks.push(
            v
              ? { name: dep, status: 'ok', version: v }
              : {
                  name: dep,
                  status: 'missing',
                  detail: dep === 'bitsandbytes' ? 'QLoRA 4bit 不可用' : '训练引擎未安装',
                },
          );
        }

        environmentRepo.update(this.db, id, {
          python_version: fsInfo.pythonVersion,
          deps_json: JSON.stringify(deps),
          status: 'ready',
        });
        const staticResult: VerifyResult = {
          environmentId: id,
          healthy: true,
          pythonPath: py,
          pythonVersion: fsInfo.pythonVersion,
          checks,
          checkedAt: new Date().toISOString(),
        };
        this.emit('env_verify_result', staticResult);
        return staticResult;
      }
      checks.push({ name: 'python', status: 'broken', detail: tail(probeVer.stderr || '解释器不可执行', 300) });
    }

    if (pythonVersion) {
      const pip = await provider.exec({ command: py, args: ['-m', 'pip', '--version'], timeoutMs: 60_000 });
      if (pip.exitCode === 0) {
        checks.push({ name: 'pip', status: 'ok', version: pip.stdout.split(' ')[1] ?? null });
      } else {
        // uv 创建的 venv 默认不含 pip，这不是缺陷：安装依赖走 uv pip
        const rp = this.providers.probeOf(row.runtime_id);
        const uvReady = rp?.uv.status === 'installed';
        checks.push(
          uvReady
            ? { name: 'pip', status: 'skipped', detail: `该环境由 uv 管理（不含 pip），安装依赖将使用 ${rp?.uv.version ?? 'uv'}` }
            : { name: 'pip', status: 'missing', detail: 'pip 不可用，依赖安装将失败' },
        );
      }

      // CUDA 可用性：仅对 torch 做一次真实 import（决定能否训练）
      const torchCheck = await this.packageVersion(provider, py, 'torch');
      checks.push(
        torchCheck ? { name: 'torch', status: 'ok', version: torchCheck } : { name: 'torch', status: 'missing', detail: '训练必需依赖未安装' },
      );
      const cuda = await provider.exec({
        command: py,
        args: [
          '-c',
          'import json\ntry:\n import torch\n print(json.dumps({"ok":bool(torch.cuda.is_available()),"cv":torch.version.cuda}))\nexcept Exception:\n print(json.dumps({"ok":None}))',
        ],
        timeoutMs: 120_000,
      });
      if (torchCheck) {
        try {
          const parsed = JSON.parse(cuda.stdout.trim().split(/\r?\n/).pop() ?? '{}') as { ok: boolean | null; cv?: string | null };
          checks.push(
            parsed.ok === true
              ? { name: 'torch.cuda', status: 'ok', version: parsed.cv ?? null }
              : { name: 'torch.cuda', status: 'broken', detail: 'CUDA 不可用（CPU 版 wheel 或 GPU 未透传）' },
          );
        } catch {
          checks.push({ name: 'torch.cuda', status: 'broken', detail: '无法解析 CUDA 探测输出' });
        }
      } else {
        checks.push({ name: 'torch.cuda', status: 'skipped', detail: 'torch 未安装' });
      }

      for (const dep of REQUIRED_TRAIN_DEPS.filter((d) => d !== 'torch')) {
        const v = await this.packageVersion(provider, py, dep);
        checks.push(v ? { name: dep, status: 'ok', version: v } : { name: dep, status: 'missing', detail: '训练必需依赖未安装' });
      }
      for (const dep of OPTIONAL_TRAIN_DEPS) {
        const v = await this.packageVersion(provider, py, dep);
        checks.push(
          v
            ? { name: dep, status: 'ok', version: v }
            : { name: dep, status: 'missing', detail: dep === 'bitsandbytes' ? 'QLoRA 4bit 不可用' : '训练引擎未安装' },
        );
      }
    } else {
      for (const dep of [...REQUIRED_TRAIN_DEPS, 'torch.cuda', ...OPTIONAL_TRAIN_DEPS]) {
        checks.push({ name: dep, status: 'skipped', detail: '解释器不可用，跳过' });
      }
    }

    const pythonOk = checks.find((c) => c.name === 'python')?.status === 'ok';
    const healthy = Boolean(pythonOk);

    const deps: Record<string, string | null> = {};
    for (const c of checks) {
      if (c.name === 'python' || c.name === 'pip') continue;
      deps[c.name] = c.version ?? null;
    }
    environmentRepo.update(this.db, id, {
      python_version: pythonVersion,
      deps_json: JSON.stringify(deps),
      status: healthy ? 'ready' : 'broken',
    });

    const result: VerifyResult = {
      environmentId: id,
      healthy,
      pythonPath: py,
      pythonVersion,
      checks,
      checkedAt: new Date().toISOString(),
    };
    this.emit('env_verify_result', result);
    return result;
  }

  private async packageVersion(provider: RuntimeProvider, python: string, pkg: string): Promise<string | null> {
    const r = await provider.exec({ command: python, args: ['-c', PY_PACKAGE_SCRIPT, pkg], timeoutMs: 60_000 });
    if (r.exitCode !== 0) return null;
    try {
      return (JSON.parse(r.stdout.trim().split(/\r?\n/).pop() ?? '{}') as { v: string | null }).v;
    } catch {
      return null;
    }
  }

  async remove(id: string, deleteFiles = true): Promise<void> {
    const { provider, row } = this.resolve(id);
    if (deleteFiles) {
      if (!this.isSafeEnvPath(provider, row.root_path)) {
        throw new FtError('FT_E9001', `拒绝删除非环境目录: ${row.root_path}`, '环境目录必须位于受管根目录内');
      }
      await provider.remove(row.root_path);
    }
    environmentRepo.remove(this.db, id);
    this.emit('env_deleted', { environmentId: id });
  }

  /** 删除保护：路径必须落在受管环境根之下，禁止 rm -rf 打到别处。 */
  private isSafeEnvPath(provider: RuntimeProvider, rootPath: string): boolean {
    const normalized = rootPath.replace(/\\/g, '/').replace(/\/+$/, '');
    if (provider.kind === 'windows-native') {
      const base = path.resolve(this.paths.envsDir).replace(/\\/g, '/').toLowerCase();
      return normalized.toLowerCase().startsWith(`${base}/`);
    }
    const markers = ['/.finetune-studio/environments/', '/finetune-studio/'];
    const ambient = provider.toRuntimePath(this.paths.envsDir);
    if (ambient && normalized.startsWith(`${ambient.replace(/\/+$/, '')}/`)) return true;
    return markers.some((m) => normalized.includes(m));
  }

  private resolve(id: string): { provider: RuntimeProvider; row: EnvironmentRow } {
    const row = environmentRepo.get(this.db, id);
    if (!row) throw new FtError('FT_E1103', `环境不存在: ${id}`);
    const provider = this.providers.get(row.runtime_id);
    if (!provider) throw new FtError('FT_E1103', `环境所属运行时不存在: ${row.runtime_id}`);
    return { provider, row };
  }
}
