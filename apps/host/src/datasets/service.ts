import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  DatasetDTO,
  DatasetPreview,
  DatasetProfile,
  DatasetSchema,
  DatasetValidationReport,
  DatasetVersionDTO,
  ModelDetailDTO,
  PreviewRow,
  TokenStats,
  ValidationIssue,
} from '@ft/protocol';
import { FtError } from '@ft/protocol';
import type { Db } from '../store/driver.js';
import {
  datasetRepo,
  datasetVersionRepo,
  modelRepo,
  settingsRepo,
  toDatasetDTO,
  toModelDTO,
  type DatasetVersionRow,
} from '../store/repos.js';
import type { AppPaths } from '../util/paths.js';
import type { ProviderRegistry } from '../providers/registry.js';
import type { RuntimeProvider } from '../providers/types.js';
import { safeJoin } from '../util/paths.js';
import type { EventBus } from '../events/bus.js';
import { createLogger } from '../logger.js';
import { detectFormat, iterateSamples, textOf, toTurns } from './parse.js';
import { validateFile } from './validate.js';
import { inspectModelDir } from '../models/inspect.js';
import { canonicalPath, normalizeImportPath } from '../models/import-resolve.js';
import { execFile } from '../util/exec.js';

const log = createLogger('dataset');

export interface ImportDatasetResult {
  dataset: DatasetDTO;
  report: DatasetValidationReport;
}

export interface SplitOptions {
  ratio: number;
  seed?: number;
  /** 输出格式：auto 保持与原数据一致（messages/sharegpt 归一为 sharegpt） */
  targetFormat?: 'auto' | 'alpaca' | 'sharegpt';
}

function toVersionDTO(row: DatasetVersionRow): DatasetVersionDTO {
  let tokenStats: TokenStats | null = null;
  if (row.token_stats_json) {
    try {
      tokenStats = JSON.parse(row.token_stats_json) as TokenStats;
    } catch {
      tokenStats = null;
    }
  }
  return {
    id: row.id,
    datasetId: row.dataset_id,
    version: row.version,
    path: row.path,
    trainPath: row.train_path,
    valPath: row.val_path,
    splitRatio: row.split_ratio,
    sampleCount: row.sample_count,
    trainCount: row.train_count,
    valCount: row.val_count,
    checksum: row.checksum,
    tokenStats,
    createdAt: row.created_at,
  };
}

function toModelDetail(row: ReturnType<typeof modelRepo.get>): ModelDetailDTO | null {
  if (!row) return null;
  const base = toModelDTO(row);
  let detail: Partial<ModelDetailDTO> = {};
  if (row.detail_json) {
    try {
      detail = JSON.parse(row.detail_json) as Partial<ModelDetailDTO>;
    } catch {
      detail = {};
    }
  }
  return {
    ...base,
    files: detail.files ?? [],
    tokenizerFiles: detail.tokenizerFiles ?? [],
    weightFiles: detail.weightFiles ?? [],
    hasAdapterConfig: detail.hasAdapterConfig ?? false,
    hasQuantizationConfig: detail.hasQuantizationConfig ?? false,
    hiddenSize: row.hidden_size,
    numLayers: row.num_layers,
    vocabSize: row.vocab_size,
    intermediateSize: detail.intermediateSize ?? null,
    paramsSource: detail.paramsSource ?? 'none',
    adapter: detail.adapter ?? null,
    warnings: detail.warnings ?? [],
    importedAt: row.created_at,
  };
}

export class ModelService {
  constructor(
    private readonly db: Db,
    private readonly paths: AppPaths,
    private readonly emit: (event: string, payload: unknown) => void = () => {},
    private readonly providers?: ProviderRegistry,
  ) {}

  list(): ModelDetailDTO[] {
    return modelRepo
      .list(this.db)
      .map((row) => toModelDetail(row))
      .filter((x): x is ModelDetailDTO => x !== null);
  }

  get(id: string): ModelDetailDTO {
    const detail = toModelDetail(modelRepo.get(this.db, id));
    if (!detail) throw new FtError('FT_E4001', `模型不存在: ${id}`);
    return detail;
  }

  /** 导入 = 真实读取目录内容后落库；不复制权重文件（模型可能几十 GB）。 */
  async import(input: { path: string; name?: string; runtimeId?: string; distro?: string }): Promise<ModelDetailDTO> {
    let raw = input.path.trim().replace(/^["']+|["']+$/g, '');

    // ~ 展开需要运行时 $HOME；这里先解析出 provider，再交给 normalizeImportPath
    if (raw === '~' || raw.startsWith('~/') || raw.startsWith('~\\')) {
      const provider = this.pickProvider(input, null);
      const home = await this.resolveHome(provider);
      if (!home) {
        throw new FtError('FT_E1203', '无法在运行时内解析 $HOME', '请改用绝对路径（如 /home/<user>/...）');
      }
      raw = home + raw.slice(1);
    }

    const norm = normalizeImportPath(raw);
    let fsDir: string | undefined;
    let normalized: string;

    if (norm.kind === 'win') {
      normalized = canonicalPath(norm.value);
    } else {
      // posix / unc-wsl：DB 存 Linux 路径，读取走 Provider 映射（WSL → UNC）
      normalized = norm.value;
      const resolved = this.mapToHost(normalized, input, norm.distro);
      fsDir = resolved.fsDir;
    }

    const info = inspectModelDir(normalized, fsDir);

    // 同一路径重复导入 = 刷新元数据：保留原有名字（除非显式改名），并明确告知
    const canonical = canonicalPath(info.path);
    const existing = modelRepo.findByPath(this.db, canonical);
    if (existing) {
      info.warnings.push(`该路径已导入（${existing.name}），本次为刷新元数据`);
    }

    // 模型目录通常在数据目录之外；只把 Windows 路径记入白名单（Linux 路径由 runtime 接管）
    if (norm.kind === 'win') settingsRepo.addRoot(this.db, path.dirname(info.path));

    const id = modelRepo.create(this.db, {
      name: input.name?.trim() || existing?.name || info.name,
      path: canonical,
      kind: info.kind,
      architecture: info.architecture,
      paramsCount: info.paramsCount,
      hiddenSize: info.hiddenSize,
      numLayers: info.numLayers,
      vocabSize: info.vocabSize,
      dtype: info.dtype,
      quantization: info.quantization,
      detailJson: JSON.stringify({
        files: info.files,
        tokenizerFiles: info.tokenizerFiles,
        weightFiles: info.weightFiles,
        hasAdapterConfig: info.hasAdapterConfig,
        hasQuantizationConfig: info.hasQuantizationConfig,
        intermediateSize: info.intermediateSize,
        paramsSource: info.paramsSource,
        adapter: info.adapter,
        modality: info.modality,
        trainable: info.trainable,
        warnings: info.warnings,
      }),
    });

    const detail = this.get(id);
    this.emit('model_imported', { model: detail });
    log.info('model imported', {
      id,
      kind: detail.kind,
      params: detail.paramsCount,
      trainable: info.trainable,
      warnings: info.warnings.length,
    });
    return detail;
  }

  /**
   * 选出用于读取该路径的 Provider。
   * 显式 runtimeId 优先；其次发行版名；最后在可用 WSL 运行时里按"路径真实存在"筛选。
   */
  private pickProvider(
    input: { runtimeId?: string; distro?: string },
    distroHint: string | null,
  ): RuntimeProvider {
    if (input.runtimeId) {
      const p = this.providers?.get(input.runtimeId);
      if (!p) throw new FtError('FT_E1201', `未知运行时: ${input.runtimeId}`);
      return p;
    }
    const distro = distroHint ?? input.distro;
    if (distro) {
      const p = this.providers?.ensureWsl(distro);
      if (p) return p;
    }
    const fallback = this.providers?.list().find((p) => p.kind === 'wsl');
    if (!fallback) {
      throw new FtError(
        'FT_E1201',
        '未找到可用的 WSL 运行时，无法读取 Linux 路径',
        '请在环境页接入 WSL 发行版，或改用 Windows 路径',
      );
    }
    return fallback;
  }

  /**
   * Linux 路径 → 宿主可读路径。
   * 未指定发行版且有多个 WSL 运行时按"映射后目录真实存在"挑选，避免全压到默认发行版。
   */
  private mapToHost(
    linuxPath: string,
    input: { runtimeId?: string; distro?: string },
    distroHint: string | null,
  ): { provider: RuntimeProvider; fsDir: string } {
    const explicit = input.runtimeId ?? (distroHint ?? input.distro);
    const pool = explicit
      ? [this.pickProvider(input, distroHint)]
      : (this.providers?.list().filter((p) => p.kind === 'wsl') ?? []);
    if (pool.length === 0) {
      throw new FtError('FT_E1201', '未找到可用的 WSL 运行时，无法读取 Linux 路径', '请在环境页接入 WSL 发行版');
    }

    let lastMapped: { provider: RuntimeProvider; fsDir: string } | null = null;
    for (const provider of pool) {
      const mapped = provider.toFsPath(linuxPath);
      if (!mapped) continue;
      lastMapped = { provider, fsDir: mapped };
      if (fs.existsSync(mapped)) return lastMapped;
    }
    if (lastMapped) return lastMapped;
    throw new FtError('FT_E1203', `无法把 Linux 路径映射到宿主文件系统: ${linuxPath}`);
  }

  async reimport(id: string): Promise<ModelDetailDTO> {
    const existing = this.get(id);
    return this.import({ path: existing.path, name: existing.name });
  }

  /** 优先用已缓存的 probe；没有则现场执行一次真实探测，不猜测。 */
  private async resolveHome(provider: RuntimeProvider): Promise<string | null> {
    const cached = this.providers?.probeOf(provider.id)?.home;
    if (cached) return cached;
    try {
      const r = await provider.exec({ command: 'sh', args: ['-c', 'printf %s "$HOME"'], timeoutMs: 15_000 });
      const home = r.exitCode === 0 ? r.stdout.trim() : '';
      return home && home.startsWith('/') ? home : null;
    } catch {
      return null;
    }
  }

  remove(id: string): void {
    const existing = modelRepo.get(this.db, id);
    if (!existing) throw new FtError('FT_E4001', `模型不存在: ${id}`);
    modelRepo.softDelete(this.db, id);
    this.emit('model_removed', { modelId: id });
  }
}

export class DatasetService {
  constructor(
    private readonly db: Db,
    private readonly paths: AppPaths,
    private readonly emit: (event: string, payload: unknown) => void = () => {},
  ) {}

  list(): DatasetDTO[] {
    return datasetRepo.list(this.db).map(toDatasetDTO);
  }

  getRow(id: string) {
    const row = datasetRepo.get(this.db, id);
    if (!row) throw new FtError('FT_E3001', `数据集不存在: ${id}`);
    return row;
  }

  async import(input: { path: string; name?: string; forceSchema?: DatasetSchema }): Promise<ImportDatasetResult> {
    const file = path.resolve(input.path);
    if (!fs.existsSync(file)) throw new FtError('FT_E3001', `文件不存在: ${file}`);
    fs.statSync(file);

    const format = detectFormat(file);
    const result = await validateFile(file, input.forceSchema ? { forceSchema: input.forceSchema } : {});
    if (result.profile.totalSamples === 0) {
      throw new FtError('FT_E3001', '文件中没有可解析的样本');
    }

    settingsRepo.addRoot(this.db, path.dirname(file));

    const report: DatasetValidationReport = {
      datasetId: '',
      profile: result.profile,
      issues: result.issues,
      blockingCount: result.blockingCount,
      checkedAt: new Date().toISOString(),
    };

    const id = datasetRepo.create(this.db, {
      name: input.name?.trim() || path.basename(file),
      path: file,
      format,
      schemaKind: result.profile.schema,
      fieldMap: {},
      sampleCount: result.profile.totalSamples,
      profileJson: JSON.stringify(result.profile),
      validationJson: JSON.stringify(result.issues),
    });

    report.datasetId = id;
    const dto = toDatasetDTO(this.getRow(id));
    this.emit('dataset_imported', { dataset: dto, report });
    log.info('dataset imported', { id, samples: dto.sampleCount, schema: dto.schemaKind, blocking: result.blockingCount });
    return { dataset: dto, report };
  }

  async validate(id: string, maxChars?: number): Promise<DatasetValidationReport> {
    const row = this.getRow(id);
    const result = await validateFile(row.path, maxChars ? { maxChars } : {});
    datasetRepo.updateProfile(this.db, id, JSON.stringify(result.profile), JSON.stringify(result.issues), result.profile.totalSamples);
    const report: DatasetValidationReport = {
      datasetId: id,
      profile: result.profile,
      issues: result.issues,
      blockingCount: result.blockingCount,
      checkedAt: new Date().toISOString(),
    };
    this.emit('dataset_validated', { report });
    return report;
  }

  profile(id: string): DatasetProfile {
    const row = this.getRow(id);
    if (!row.profile_json) throw new FtError('FT_E3001', '尚未校验，请先运行校验');
    return JSON.parse(row.profile_json) as DatasetProfile;
  }

  issues(id: string): ValidationIssue[] {
    const row = this.getRow(id);
    if (!row.validation_json) return [];
    try {
      return JSON.parse(row.validation_json) as ValidationIssue[];
    } catch {
      return [];
    }
  }

  /** 预览：按需读取片段，不把整份数据送前端（NFR-03）。 */
  async preview(id: string, offset: number, limit: number): Promise<DatasetPreview> {
    const row = this.getRow(id);
    const format = detectFormat(row.path);
    const schema = (row.schema_kind || 'custom') as DatasetSchema;
    const maxOffset = Math.max(0, offset);
    const maxLimit = Math.min(Math.max(1, limit), 200);

    const rows: PreviewRow[] = [];
    let index = 0;
    let total = 0;
    for await (const rec of iterateSamples(row.path, format)) {
      total = rec.index + 1;
      if (!rec.value) continue;
      if (rec.index < maxOffset) continue;
      if (rows.length >= maxLimit) continue; // 继续遍历只为统计总数，不保存
      const turns = toTurns(rec.value, schema);
      const text = textOf(turns, rec.value);
      rows.push({
        index: rec.index,
        turns: turns ? turns.map((t) => ({ role: t.role, content: truncate(t.content, 800) })) : null,
        text: truncate(text, 1200),
        truncated: text.length > 1200,
      });
      if (rows.length >= maxLimit && total > maxOffset + maxLimit) {
        // 已取够且已知超过窗口，可提前结束
        break;
      }
    }

    return { datasetId: id, offset: maxOffset, limit: maxLimit, total, rows };
  }

  /**
   * 划分训练/验证集并生成可训练文件。
   * 说明：不做格式"猜测"——alpaca 保持 alpaca；sharegpt/messages 统一输出 sharegpt（human/gpt）。
   */
  async split(id: string, options: SplitOptions): Promise<DatasetVersionDTO> {
    const row = this.getRow(id);
    const ratio = Math.min(Math.max(options.ratio ?? 0.05, 0), 0.5);
    const seed = options.seed ?? 42;
    const format = detectFormat(row.path);
    const schema = (row.schema_kind || 'custom') as DatasetSchema;
    if (schema === 'custom') throw new FtError('FT_E3001', '数据结构无法识别，无法生成训练文件');

    const requested = options.targetFormat ?? 'auto';
    const target: 'alpaca' | 'sharegpt' =
      requested === 'auto' ? (schema === 'alpaca' ? 'alpaca' : 'sharegpt') : requested;

    const collected: Record<string, unknown>[] = [];
    for await (const rec of iterateSamples(row.path, format)) {
      if (!rec.value) continue;
      const turns = toTurns(rec.value, schema);
      if (!turns) continue;
      const text = textOf(turns, rec.value).trim();
      if (!text) continue;
      collected.push(convertForTarget(rec.value, turns, schema, target));
      if (collected.length > 2_000_000) throw new FtError('FT_E3001', '样本量超过 200 万，请先拆分数据集');
    }

    if (collected.length === 0) throw new FtError('FT_E3001', '没有可用样本（全部为空或不可解析）');

    const shuffled = shuffleDeterministic(collected, seed);
    const valCount = ratio > 0 ? Math.max(1, Math.round(shuffled.length * ratio)) : 0;
    const valSet = shuffled.slice(0, valCount);
    const trainSet = shuffled.slice(valCount);

    const version = datasetVersionRepo.nextVersion(this.db, id);
    const outDir = safeJoin(this.paths.datasetsDir, id, `v${version}`);
    fs.mkdirSync(outDir, { recursive: true });

    const trainPath = path.join(outDir, 'train.jsonl');
    const valPath = valCount > 0 ? path.join(outDir, 'val.jsonl') : null;
    const trainHash = writeJsonl(trainPath, trainSet);
    const valHash = valPath ? writeJsonl(valPath, valSet) : null;

    const datasetJson = path.join(outDir, 'dataset_info.json');
    fs.writeFileSync(
      datasetJson,
      JSON.stringify(
        {
          'ftstudio-dataset': {
            file_name: 'train.jsonl',
            formatting: target === 'alpaca' ? 'alpaca' : 'sharegpt',
            columns: target === 'alpaca' ? { prompt: 'instruction', response: 'output' } : { messages: 'conversations', roles: { user: 'human', assistant: 'gpt' } },
          },
        },
        null,
        2,
      ),
      'utf8',
    );

    const checksum = crypto.createHash('sha256').update(`${trainHash}:${valHash ?? ''}`).digest('hex');

    const created = datasetVersionRepo.create(this.db, {
      datasetId: id,
      path: outDir,
      trainPath,
      valPath,
      splitRatio: ratio,
      sampleCount: collected.length,
      trainCount: trainSet.length,
      valCount: valSet.length,
      checksum,
      operations: [
        { op: 'import', at: row.created_at, source: row.path },
        { op: 'filter', note: '剔除空内容与不可解析样本' },
        { op: 'convert', from: schema, to: target },
        { op: 'split', ratio, seed },
        { op: 'write', files: [trainPath, ...(valPath ? [valPath] : []), datasetJson] },
      ],
    });

    const dto = toVersionDTO(created);
    this.emit('dataset_version_created', { version: dto });
    log.info('dataset split done', { datasetId: id, version: dto.version, train: trainSet.length, val: valSet.length });
    return dto;
  }

  versions(id: string): DatasetVersionDTO[] {
    this.getRow(id);
    return datasetVersionRepo.list(this.db, id).map(toVersionDTO);
  }

  /**
   * Token 统计：必须用目标模型的 tokenizer。
   * 若解释器内没有 transformers/tokenizers，返回 unavailable 并说明原因，绝不用字符数冒充 token 数。
   */
  async tokenStats(id: string, opts: { modelPath?: string; modelId?: string; limit?: number; python?: string }): Promise<TokenStats> {
    const row = this.getRow(id);
    const limit = opts.limit ?? 2048;

    let modelPath = opts.modelPath ?? null;
    if (!modelPath && opts.modelId) {
      const model = modelRepo.get(this.db, opts.modelId);
      if (!model) throw new FtError('FT_E4001', `模型不存在: ${opts.modelId}`);
      modelPath = model.path;
    }
    if (!modelPath) throw new FtError('FT_E3001', '需要指定 modelId 或 modelPath 才能做 tokenizer 统计');

    const python = opts.python ?? process.env.FT_PYTHON ?? 'python';
    const script = TOKEN_STATS_SCRIPT;
    const r = await execFile(
      python,
      ['-c', script, modelPath, row.path, String(limit)],
      { timeoutMs: 600_000, maxOutputBytes: 4 * 1024 * 1024 },
    );

    if (r.spawnError === 'ENOENT') {
      return unavailable(limit, `找不到 Python 解释器（${python}），无法做 tokenizer 统计`);
    }
    let parsed: TokenStatsPayload;
    try {
      parsed = JSON.parse(r.stdout.trim().split(/\r?\n/).pop() ?? '{}') as TokenStatsPayload;
    } catch {
      return unavailable(limit, `tokenizer 统计输出无法解析：${r.stderr.slice(0, 300)}`);
    }
    if (parsed.error) {
      return unavailable(limit, parsed.detail ?? parsed.error);
    }
    const stats: TokenStats = {
      method: 'tokenizer',
      tokenizerPath: modelPath,
      totalSamples: parsed.count ?? 0,
      totalTokens: parsed.total_tokens ?? null,
      percentiles: parsed.percentiles ?? null,
      overLimitCount: parsed.over_limit ?? null,
      limit,
      note: `使用 ${modelPath} 的 tokenizer 统计（前 ${parsed.count ?? 0} 条样本）`,
    };
    return stats;
  }
}

interface TokenStatsPayload {
  error?: string;
  detail?: string;
  count?: number;
  total_tokens?: number;
  over_limit?: number;
  percentiles?: { p50: number; p90: number; p99: number; max: number } | null;
}

const TOKEN_STATS_SCRIPT = `
import json, sys
out = {}
try:
    model_path, data_path, limit = sys.argv[1], sys.argv[2], int(sys.argv[3])
except Exception as e:
    print(json.dumps({"error": "bad_args", "detail": str(e)})); sys.exit(0)
try:
    from transformers import AutoTokenizer
except Exception as e:
    print(json.dumps({"error": "no_transformers", "detail": "未安装 transformers: %s" % e})); sys.exit(0)
try:
    tok = AutoTokenizer.from_pretrained(model_path, trust_remote_code=False)
except Exception as e:
    print(json.dumps({"error": "tokenizer_load_failed", "detail": str(e)})); sys.exit(0)

def texts(path):
    if path.endswith(".jsonl") or path.endswith(".ndjson"):
        with open(path, "r", encoding="utf-8") as fh:
            for line in fh:
                line = line.strip()
                if not line:
                    continue
                try:
                    obj = json.loads(line)
                except Exception:
                    continue
                yield obj
    else:
        with open(path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
        if isinstance(data, dict):
            data = data.get("data") or data.get("samples") or [data]
        for obj in data:
            yield obj

def to_text(obj):
    if isinstance(obj, dict):
        if isinstance(obj.get("conversations"), list):
            return "\\n".join(str(t.get("value", "")) for t in obj["conversations"] if isinstance(t, dict))
        if isinstance(obj.get("messages"), list):
            return "\\n".join(str(t.get("content", "")) for t in obj["messages"] if isinstance(t, dict))
        parts = [obj.get("instruction"), obj.get("input"), obj.get("output")]
        return "\\n".join(str(p) for p in parts if p)
    return str(obj)

lengths = []
total_tokens = 0
over = 0
for obj in texts(data_path):
    text = to_text(obj)
    if not text:
        continue
    try:
        n = len(tok(text, add_special_tokens=True)["input_ids"])
    except Exception:
        continue
    lengths.append(n)
    total_tokens += n
    if n > limit:
        over += 1

if not lengths:
    print(json.dumps({"error": "no_samples", "detail": "未能从数据集中读到文本"})); sys.exit(0)

lengths.sort()
def pct(p):
    if not lengths:
        return 0
    i = min(len(lengths) - 1, max(0, round(p / 100.0 * (len(lengths) - 1))))
    return lengths[i]

print(json.dumps({
    "count": len(lengths),
    "total_tokens": total_tokens,
    "over_limit": over,
    "percentiles": {"p50": pct(50), "p90": pct(90), "p99": pct(99), "max": lengths[-1]},
}))
`;

function unavailable(limit: number, note: string): TokenStats {
  return {
    method: 'unavailable',
    tokenizerPath: null,
    totalSamples: 0,
    totalTokens: null,
    percentiles: null,
    overLimitCount: null,
    limit,
    note,
  };
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n)}…`;
}

/** 按目标格式转换单条样本。 */
export function convertForTarget(
  sample: Record<string, unknown>,
  turns: { role: string; content: string }[],
  sourceSchema: DatasetSchema,
  target: 'alpaca' | 'sharegpt',
): Record<string, unknown> {
  if (target === 'alpaca') {
    if (sourceSchema === 'alpaca') {
      return {
        instruction: String(sample.instruction ?? sample.question ?? ''),
        input: String(sample.input ?? ''),
        output: String(sample.output ?? sample.answer ?? ''),
        ...(typeof sample.system === 'string' ? { system: sample.system } : {}),
      };
    }
    const user = turns.filter((t) => t.role === 'user').map((t) => t.content).join('\n');
    const assistant = turns.filter((t) => t.role === 'assistant').map((t) => t.content).join('\n');
    const systemMsg = turns.find((t) => t.role === 'system');
    return {
      instruction: user,
      input: '',
      output: assistant,
      ...(systemMsg ? { system: systemMsg.content } : {}),
    };
  }

  // sharegpt：human/gpt 是 LLaMA-Factory 的通用写法
  return {
    conversations: turns
      .filter((t) => t.role !== 'tool')
      .map((t) => ({ from: t.role === 'assistant' ? 'gpt' : t.role === 'system' ? 'system' : 'human', value: t.content })),
    ...(typeof sample.system === 'string' ? { system: sample.system } : {}),
  };
}

/** 确定性洗牌（同 seed 同结果，保证划分可复现）。 */
export function shuffleDeterministic<T>(items: T[], seed: number): T[] {
  const out = [...items];
  let state = seed >>> 0 || 1;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(next() * (i + 1));
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

function writeJsonl(file: string, rows: Record<string, unknown>[]): string {
  const hash = crypto.createHash('sha256');
  const chunks: string[] = [];
  for (const row of rows) {
    const line = JSON.stringify(row);
    chunks.push(line);
    hash.update(line).update('\n');
  }
  fs.writeFileSync(file, chunks.join('\n') + (chunks.length ? '\n' : ''), 'utf8');
  return hash.digest('hex');
}

export type { EventBus };
