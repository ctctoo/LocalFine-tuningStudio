import fs from 'node:fs';
import path from 'node:path';
import type { ModelFileInfo } from '@ft/protocol';
import { FtError } from '@ft/protocol';

export interface AdapterInfo {
  r: number | null;
  alpha: number | null;
  targetModules: string[];
  baseModel: string | null;
}

export interface ModelInspection {
  name: string;
  path: string;
  kind: 'base' | 'lora_adapter' | 'merged' | 'quantized' | 'unverified';
  architecture: string | null;
  paramsCount: number | null;
  paramsSource: 'index' | 'config-estimate' | 'none';
  hiddenSize: number | null;
  numLayers: number | null;
  vocabSize: number | null;
  intermediateSize: number | null;
  dtype: string | null;
  quantization: string | null;
  files: ModelFileInfo[];
  tokenizerFiles: string[];
  weightFiles: string[];
  hasAdapterConfig: boolean;
  hasQuantizationConfig: boolean;
  adapter: AdapterInfo | null;
  warnings: string[];
}

const TOKENIZER_NAMES = [
  'tokenizer.json',
  'tokenizer_config.json',
  'tokenizer.model',
  'vocab.json',
  'merges.txt',
  'special_tokens_map.json',
  'sentencepiece.bpe.model',
];

const DTYPE_BYTES: Record<string, number> = {
  float32: 4,
  fp32: 4,
  float16: 2,
  fp16: 2,
  bfloat16: 2,
  bf16: 2,
  int8: 1,
  uint8: 1,
};

function classifyFile(name: string): ModelFileInfo['kind'] {
  if (name.endsWith('.safetensors') || name.endsWith('.bin') || name.endsWith('.gguf') || name.endsWith('.pt')) {
    return name.includes('.index.') ? 'index' : 'weights';
  }
  if (name.endsWith('.index.json')) return 'index';
  if (name === 'adapter_config.json' || name.startsWith('adapter_')) return 'adapter';
  if (name === 'config.json' || name === 'generation_config.json') return 'config';
  if (TOKENIZER_NAMES.includes(name)) return 'tokenizer';
  return 'other';
}

/**
 * 检查目录是否为可用的 Hugging Face 模型目录。
 * 原则：只根据**文件内容**判断，不靠目录名猜；信息缺失就报缺失，不补齐默认值。
 */
export function inspectModelDir(inputPath: string, fsDir?: string): ModelInspection {
  // inputPath 是 runtime 视角路径（如 /home/chan/...），存库并用于训练；
  // fsDir 是宿主可读路径（WSL → \\wsl.localhost\\Distro\\...），仅用于静态读取。
  const dir = fsDir ?? path.resolve(inputPath);
  if (!fs.existsSync(dir)) throw new FtError('FT_E4001', `目录不存在: ${dir}`, inputPath);
  const stat = fs.statSync(dir);
  if (!stat.isDirectory()) throw new FtError('FT_E4001', `不是目录: ${dir}`, inputPath);

  // UNC/9p 下符号链接的 Dirent.isFile() 为 false，但目标可读；放宽到"非目录"
  const entries = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => !d.isDirectory());
  const files: ModelFileInfo[] = entries.map((e) => {
    const full = path.join(dir, e.name);
    return { name: e.name, sizeBytes: safeSize(full), kind: classifyFile(e.name) };
  });

  const names = new Set(entries.map((e) => e.name));
  const warnings: string[] = [];

  const configPath = path.join(dir, 'config.json');
  const hasConfig = names.has('config.json');
  const hasAdapterConfig = names.has('adapter_config.json');
  // LoRA adapter 目录没有 config.json，只有 adapter_config.json —— 不能一刀切拒绝。
  if (!hasConfig && !hasAdapterConfig) {
    throw new FtError('FT_E4001', '缺少 config.json / adapter_config.json，不是有效的模型目录', dir);
  }

  let config: Record<string, unknown> = {};
  if (hasConfig) {
    try {
      config = JSON.parse(fs.readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    } catch (e) {
      throw new FtError('FT_E4001', `config.json 解析失败: ${(e as Error).message}`, configPath);
    }
  }

  const weightFiles = files.filter((f) => f.kind === 'weights').map((f) => f.name);
  const indexFile = files.find((f) => f.name.endsWith('.safetensors.index.json'));

  // 既无权重也无 adapter → 只有配置骨架，无法训练
  if (weightFiles.length === 0 && !hasAdapterConfig && !indexFile) {
    throw new FtError('FT_E4001', '未找到权重文件（*.safetensors / *.bin / *.gguf）或 adapter 配置', dir);
  }

  const architectures = asStringArray(config.architectures);
  const quantizationConfig = config.quantization_config as Record<string, unknown> | undefined;
  const hasQuantizationConfig = Boolean(quantizationConfig) || weightFiles.some((f) => f.endsWith('.gguf'));

  let quantization: string | null = null;
  if (quantizationConfig) {
    const method = String(quantizationConfig.quant_method ?? quantizationConfig.quant_type ?? 'unknown');
    const bits = quantizationConfig.bits ?? quantizationConfig.w_bit;
    quantization = bits ? `${method}-${String(bits)}bit` : method;
  } else if (weightFiles.some((f) => f.endsWith('.gguf'))) {
    quantization = 'gguf';
  }

  let adapter: AdapterInfo | null = null;
  if (hasAdapterConfig) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(dir, 'adapter_config.json'), 'utf8')) as Record<string, unknown>;
      const targets = raw.target_modules;
      adapter = {
        r: asNumber(raw.r),
        alpha: asNumber(raw.lora_alpha),
        targetModules: Array.isArray(targets) ? targets.map(String) : typeof targets === 'string' ? [targets] : [],
        baseModel: typeof raw.base_model_name_or_path === 'string' ? raw.base_model_name_or_path : null,
      };
    } catch {
      warnings.push('adapter_config.json 存在但无法解析');
    }
  }

  const hiddenSize = asNumber(config.hidden_size) ?? asNumber(config.n_embd) ?? asNumber(config.d_model);
  const numLayers =
    asNumber(config.num_hidden_layers) ?? asNumber(config.n_layer) ?? asNumber(config.num_layers) ?? asNumber(config.n_layers);
  const vocabSize = asNumber(config.vocab_size);
  const intermediateSize =
    asNumber(config.intermediate_size) ?? asNumber(config.ffn_dim) ?? asNumber(config.n_inner) ?? null;

  const dtype = normalizeDtype(config.torch_dtype);

  // 参数量：优先读 safetensors 索引的 total_size（精确），否则按结构推算（标注为估算）
  let paramsCount: number | null = null;
  let paramsSource: ModelInspection['paramsSource'] = 'none';
  if (indexFile) {
    try {
      const idx = JSON.parse(fs.readFileSync(path.join(dir, indexFile.name), 'utf8')) as {
        metadata?: { total_size?: number };
        weight_map?: Record<string, string>;
      };
      const totalSize = idx.metadata?.total_size;
      const bytesPer = DTYPE_BYTES[dtype ?? 'float16'] ?? 2;
      if (typeof totalSize === 'number' && totalSize > 0) {
        paramsCount = Math.round(totalSize / bytesPer);
        paramsSource = 'index';
      }
    } catch {
      warnings.push('safetensors 索引文件无法解析，参数量退回估算');
    }
  }
  if (paramsCount === null) {
    const est = estimateParams({ hiddenSize, numLayers, vocabSize, intermediateSize, tieWordEmbeddings: Boolean(config.tie_word_embeddings) });
    if (est) {
      paramsCount = est;
      paramsSource = 'config-estimate';
    }
  }

  const tokenizerFiles = files.filter((f) => f.kind === 'tokenizer').map((f) => f.name);
  if (tokenizerFiles.length === 0) {
    warnings.push('未找到 tokenizer 文件，训练前需要补齐（否则引擎无法编码数据）');
  }
  if (!hasConfig) warnings.push('无 config.json（LoRA adapter 目录正常现象），合并时需指定基座模型');

  let kind: ModelInspection['kind'];
  if (hasAdapterConfig) kind = 'lora_adapter';
  else if (quantization) kind = 'quantized';
  else if (config.architectures && architectures.length > 0 && weightFiles.length > 0) kind = 'base';
  else kind = 'unverified';

  if (kind === 'base' && weightFiles.length > 1 && !indexFile && !weightFiles.every((f) => /-\d{5}-of-\d{5}/.test(f))) {
    warnings.push('存在多个权重文件但没有 safetensors 索引，可能不是分片格式');
  }
  if (kind === 'lora_adapter' && !adapter?.baseModel) {
    warnings.push('adapter 未记录 base_model_name_or_path，合并时需要手动指定基座模型');
  }

  return {
    name: path.basename(dir),
    path: inputPath,
    kind,
    architecture: architectures[0] ?? (typeof config.model_type === 'string' ? config.model_type : null),
    paramsCount,
    paramsSource,
    hiddenSize,
    numLayers,
    vocabSize,
    intermediateSize,
    dtype,
    quantization,
    files: files.sort((a, b) => b.sizeBytes - a.sizeBytes),
    tokenizerFiles,
    weightFiles,
    hasAdapterConfig,
    hasQuantizationConfig,
    adapter,
    warnings,
  };
}

/** 按 decoder-only 结构推算参数量（不含 embedding 之外的额外参数），结果标注为估算。 */
export function estimateParams(input: {
  hiddenSize: number | null;
  numLayers: number | null;
  vocabSize: number | null;
  intermediateSize: number | null;
  tieWordEmbeddings: boolean;
}): number | null {
  const { hiddenSize: h, numLayers: L, vocabSize: V, intermediateSize: I, tieWordEmbeddings } = input;
  if (!h || !L) return null;
  const inter = I ?? Math.round((8 / 3) * h);
  const attn = 4 * h * h; // q, k, v, o
  const mlp = 3 * h * inter; // gate, up, down（非门控模型会略高估）
  const norms = 2 * h;
  const perLayer = attn + mlp + norms;
  const embed = V ? h * V : 0;
  const lmHead = V && !tieWordEmbeddings ? h * V : 0;
  return Math.round(embed + lmHead + L * perLayer);
}

function asNumber(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function asStringArray(v: unknown): string[] {
  return Array.isArray(v) ? v.map(String) : [];
}

function normalizeDtype(v: unknown): string | null {
  if (typeof v !== 'string') return null;
  const t = v.toLowerCase().replace('torch.', '');
  if (t === 'float16' || t === 'fp16' || t === 'half') return 'float16';
  if (t === 'bfloat16' || t === 'bf16') return 'bfloat16';
  if (t === 'float32' || t === 'fp32' || t === 'float') return 'float32';
  return t;
}

function safeSize(p: string): number {
  try {
    return fs.statSync(p).size;
  } catch {
    // UNC/9p 下部分符号链接无法 stat，但文件确实存在；不作为错误
    return 0;
  }
}
