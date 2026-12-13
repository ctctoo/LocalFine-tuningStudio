import fs from 'node:fs';
import path from 'node:path';
import type { ModelFileInfo } from '@ft/protocol';
import { FtError } from '@ft/protocol';
import { formatCandidates, resolveImportTarget, suggestName } from './import-resolve.js';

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
  paramsSource: 'index' | 'manifest' | 'config-estimate' | 'none';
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
  /** text = 纯文本 CausalLM；multimodal = 含视觉/音频输入 */
  modality: 'text' | 'multimodal' | 'unknown';
  /** 当前训练引擎（transformers + PEFT，AutoModelForCausalLM）能否直接训练 */
  trainable: boolean;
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
  const resolved = resolveImportTarget(fsDir ?? path.resolve(inputPath), inputPath);
  if (!resolved.target) {
    if (resolved.candidates.length > 1) {
      throw new FtError(
        'FT_E4001',
        formatCandidates(resolved.candidates, inputPath),
        `可导入数量：${resolved.candidates.length}`,
      );
    }
    const hinted = resolved.sampleEntries.length
      ? `目录内容：${resolved.sampleEntries.join(' / ')}`
      : '该目录为空或不可读';
    throw new FtError(
      'FT_E4001',
      `未在该目录（含 3 层子目录）找到模型：缺少 config.json / adapter_config.json`,
      hinted,
    );
  }
  const dir = resolved.target.fsDir;
  const dirRuntime = resolved.target.runtimePath;
  const descended = resolved.target.descended;

  // UNC/9p 下符号链接的 Dirent.isFile() 为 false，但目标可读；放宽到"非目录"
  const entries = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => !d.isDirectory());
  const files: ModelFileInfo[] = entries.map((e) => {
    const full = path.join(dir, e.name);
    return { name: e.name, sizeBytes: safeSize(full), kind: classifyFile(e.name) };
  });

  const names = new Set(entries.map((e) => e.name));
  const warnings: string[] = [];
  if (descended.length > 0) {
    warnings.push(`已自动进入子目录定位模型：${descended.join(' / ')}`);
  }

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

  // 多模态模型的文本结构在 text_config / llm_config 下（如 Qwen3.5、Qwen2-VL）
  const textCfg = (config.text_config ?? config.llm_config ?? {}) as Record<string, unknown>;
  const struct = Object.keys(textCfg).length > 0 ? { ...config, ...textCfg } : config;
  if (Object.keys(textCfg).length > 0 && config.hidden_size === undefined) {
    warnings.push('结构参数来自 text_config（多模态模型），训练将只微调文本部分');
  }

  const hiddenSize = asNumber(struct.hidden_size) ?? asNumber(struct.n_embd) ?? asNumber(struct.d_model);
  const numLayers =
    asNumber(struct.num_hidden_layers) ?? asNumber(struct.n_layer) ?? asNumber(struct.num_layers) ?? asNumber(struct.n_layers);
  const vocabSize = asNumber(struct.vocab_size);
  const intermediateSize =
    asNumber(struct.intermediate_size) ?? asNumber(struct.ffn_dim) ?? asNumber(struct.n_inner) ?? null;

  const dtype = normalizeDtype(struct.dtype ?? struct.torch_dtype);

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

  // 合并产物的判据是 merge_manifest.json（由 merge_runner 写入），不是目录名或命名约定
  const hasMergeManifest = names.has('merge_manifest.json');
  if (hasMergeManifest) {
    // 合并时基座是 CausalLM 文本塔，config 只剩文本字段，按 config 推算会低估（如 619M vs 真实 752M）。
    // 清单里的 paramsCount 是 merge_and_unload 后实测的，优先采用。
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'merge_manifest.json'), 'utf8')) as {
        paramsCount?: number;
      };
      if (typeof manifest.paramsCount === 'number' && manifest.paramsCount > 0) {
        paramsCount = manifest.paramsCount;
        paramsSource = 'manifest';
      }
    } catch {
      /* 清单损坏不影响其它元数据 */
    }
  }

  let kind: ModelInspection['kind'];
  if (hasAdapterConfig) kind = 'lora_adapter';
  else if (quantization) kind = 'quantized';
  else if (hasMergeManifest && weightFiles.length > 0) kind = 'merged';
  else if (config.architectures && architectures.length > 0 && weightFiles.length > 0) kind = 'base';
  else kind = 'unverified';

  if (kind === 'base' && weightFiles.length > 1 && !indexFile && !weightFiles.every((f) => /-\d{5}-of-\d{5}/.test(f))) {
    warnings.push('存在多个权重文件但没有 safetensors 索引，可能不是分片格式');
  }
  if (kind === 'lora_adapter' && !adapter?.baseModel) {
    warnings.push('adapter 未记录 base_model_name_or_path，合并时需要手动指定基座模型');
  }

  // ── 模态与「能不能训练」：导入是登记元数据，但必须提前说清后续会失败的地方 ──
  const modality = detectModality(config, names);
  const { blockers, cautions } = collectBlockers({
    architecture: architectures[0] ?? null,
    hasTokenizer: tokenizerFiles.length > 0,
    weightFiles,
    hasAdapterConfig,
    modality,
    hasTextConfig: config.text_config !== undefined && typeof config.text_config === 'object',
  });
  for (const b of blockers) warnings.push(`【不可训练】${b}`);
  for (const c of cautions) warnings.push(`【注意】${c}`);

  return {
    name: suggestName(dirRuntime),
    path: dirRuntime,
    modality,
    trainable: blockers.length === 0,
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

type Modality = ModelInspection['modality'];

/** 多模态判定：只看文件与配置里的确定证据，不从目录名推断。 */
function detectModality(config: Record<string, unknown>, names: Set<string>): Modality {
  if (config.image_token_id !== undefined || config.vision_config !== undefined) return 'multimodal';
  if (config.audio_config !== undefined || config.audio_token_id !== undefined) return 'multimodal';
  if (names.has('preprocessor_config.json') || names.has('video_preprocessor_config.json')) return 'multimodal';
  return Object.keys(config).length > 0 ? 'text' : 'unknown';
}

const CAUSAL_SUPPORTED = /ForCausalLM$|LMHeadModel$/;
/**
 * 明确不可能走 CausalLM 的架构（编码器-解码器 / 视觉到文本 / 语音）。
 * 注意：*ForConditionalGeneration **不在**此列 —— Qwen3.5 这类「统一多模态配置」
 * （带 text_config）会被 transformers 的 AutoModelForCausalLM 映射到纯文本塔，
 * 实测 Qwen3_5ForConditionalGeneration → Qwen3_5ForCausalLM，可正常 LoRA 训练。
 * 能否加载最终由训练启动前的探测确认，这里只做静态初筛。
 */
const NON_CAUSAL = /ForVision2Seq$|ForImageTextToText$|ForSeq2SeqLM$|ForSpeechSeq2Seq$/;
const CONDITIONAL_GEN = /ForConditionalGeneration$/;

/** 汇总"导入后无法训练"的确定原因；blockers 阻断训练，cautions 只提醒。 */
function collectBlockers(input: {
  architecture: string | null;
  hasTokenizer: boolean;
  weightFiles: string[];
  hasAdapterConfig: boolean;
  modality: Modality;
  hasTextConfig: boolean;
}): { blockers: string[]; cautions: string[] } {
  const blockers: string[] = [];
  const cautions: string[] = [];
  const onlyGguf = input.weightFiles.length > 0 && input.weightFiles.every((f) => f.endsWith('.gguf'));
  if (onlyGguf) {
    blockers.push('权重只有 GGUF 格式，当前引擎用 transformers 加载原始权重，无法训练');
  }
  if (!input.hasTokenizer && !input.hasAdapterConfig) {
    blockers.push('缺少 tokenizer 文件，训练时无法编码数据（需要 tokenizer.json 或 tokenizer.model）');
  }

  let conditionalHandled = false;
  if (input.architecture && CONDITIONAL_GEN.test(input.architecture)) {
    if (input.hasTextConfig) {
      // 统一多模态配置：视觉塔与文本塔共用一个 config，CausalLM 只取文本部分
      conditionalHandled = true;
      if (input.modality === 'multimodal') {
        cautions.push(
          `${input.architecture} 是多模态统一配置（含 text_config）：若 AutoModelForCausalLM 支持该结构则只取文本塔，` +
            '训练只更新文本部分、视觉输入被忽略；能否加载以训练启动前的探测为准',
        );
      }
    } else {
      blockers.push(
        `架构 ${input.architecture} 是编码器-解码器 / 条件生成结构，当前引擎只按 AutoModelForCausalLM 加载；` +
          '需换用纯文本 CausalLM 模型',
      );
    }
  } else if (input.architecture && NON_CAUSAL.test(input.architecture)) {
    blockers.push(
      `架构 ${input.architecture} 不是 CausalLM，当前引擎只加载 AutoModelForCausalLM；` +
        '需换用纯文本模型或扩展引擎适配',
    );
  } else if (input.architecture && !CAUSAL_SUPPORTED.test(input.architecture) && !input.hasAdapterConfig) {
    blockers.push(`架构 ${input.architecture} 未确认为 CausalLM，训练前需验证能否加载`);
  }

  if (input.modality === 'multimodal' && !conditionalHandled && blockers.length === 0) {
    cautions.push('检测到视觉/音频输入，训练仅覆盖文本部分，多模态数据会被忽略');
  }
  return { blockers, cautions };
}
