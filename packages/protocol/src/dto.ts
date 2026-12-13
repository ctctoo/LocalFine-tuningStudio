import type { CapabilityMatrix } from './capability.js';
import type { ProbeReport } from './probe.js';

export type RuntimeKind = 'windows-native' | 'wsl';

export interface RuntimeDTO {
  id: string;
  kind: RuntimeKind;
  distro: string | null;
  label: string;
  available: boolean;
  detail?: string;
  capabilityMatrix: CapabilityMatrix | null;
}

export type EnvironmentStatus = 'creating' | 'ready' | 'broken' | 'installing';

export interface EnvironmentDTO {
  id: string;
  runtimeId: string;
  name: string;
  /** runtime 视角路径（WSL 时为 Linux 路径） */
  rootPath: string;
  /** 宿主视角路径（WSL 时用于 UI 展示/打开目录） */
  hostPath: string | null;
  pythonVersion: string | null;
  manager: 'uv' | 'venv' | 'external';
  status: EnvironmentStatus;
  lockHash: string | null;
  templateId: string | null;
  deps: Record<string, string | null>;
  createdAt: string;
  updatedAt: string;
}

export type TaskState =
  | 'CREATED'
  | 'VALIDATING'
  | 'QUEUED'
  | 'RUNNING'
  | 'CHECKPOINTING'
  | 'COMPLETED'
  | 'FAILED'
  | 'CANCELLED'
  | 'INTERRUPTED';

export interface TaskDTO {
  id: string;
  projectId: string | null;
  environmentId: string | null;
  runtimeId: string | null;
  state: TaskState;
  pid: number | null;
  startedAt: string | null;
  finishedAt: string | null;
  currentStep: number;
  totalSteps: number;
  exitCode: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  logPath: string | null;
}

export type TrainingMethod = 'lora' | 'qlora' | 'full';

export interface BaseHyperParams {
  epochs: number;
  batchSize: number;
  gradAccum: number;
  learningRate: number;
  maxSeqLen: number;
  warmupRatio: number;
  weightDecay: number;
  optimizer: string;
  scheduler: string;
  seed: number;
}

export interface LoraParams {
  rank: number;
  alpha: number;
  dropout: number;
  targetModules: string[];
  bias: 'none' | 'all' | 'lora_only';
}

export interface QuantParams {
  quantType: 'nf4' | 'fp4';
  load4bit: boolean;
  doubleQuant: boolean;
  computeDtype: 'bfloat16' | 'float16' | 'float32';
}

export interface TrainingConfigDTO {
  id: string;
  method: TrainingMethod;
  engine: string;
  preset: 'low_vram' | 'balanced' | 'perf' | 'custom';
  base: BaseHyperParams;
  lora: LoraParams | null;
  quant: QuantParams | null;
  fingerprint: string;
}

export interface ModelDTO {
  id: string;
  name: string;
  path: string;
  kind: 'base' | 'lora_adapter' | 'merged' | 'quantized' | 'unverified';
  architecture: string | null;
  paramsCount: number | null;
  dtype: string | null;
  quantization: string | null;
  createdAt: string;
}

export interface DatasetDTO {
  id: string;
  name: string;
  path: string;
  format: 'jsonl' | 'json' | 'csv';
  schemaKind: 'alpaca' | 'sharegpt' | 'messages' | 'custom';
  fieldMap: Record<string, string>;
  sampleCount: number;
  createdAt: string;
}

export interface SnapshotPayload {
  probes: ProbeReport | null;
  runtimes: RuntimeDTO[];
  environments: EnvironmentDTO[];
  models: ModelDTO[];
  datasets: DatasetDTO[];
  tasks: TaskDTO[];
  coreVersion: string;
}

export interface ApiError {
  code: string;
  message: string;
  detail?: string;
}

export type ApiResult<T> = { ok: true; data: T } | { ok: false; error: ApiError };

/* ------------------------------- Phase 2 DTO ------------------------------- */

export interface ModelFileInfo {
  name: string;
  sizeBytes: number;
  kind: 'weights' | 'index' | 'config' | 'tokenizer' | 'adapter' | 'other';
}

export interface ModelDetailDTO extends ModelDTO {
  /** 目录内文件清单（含大小），用于完整性判断 */
  files: ModelFileInfo[];
  tokenizerFiles: string[];
  weightFiles: string[];
  hasAdapterConfig: boolean;
  hasQuantizationConfig: boolean;
  hiddenSize: number | null;
  numLayers: number | null;
  vocabSize: number | null;
  intermediateSize: number | null;
  /** 参数量来源：index 精确合计 / 配置推算 / 无 */
  paramsSource: 'index' | 'manifest' | 'config-estimate' | 'none';
  adapter: { r: number | null; alpha: number | null; targetModules: string[]; baseModel: string | null } | null;
  warnings: string[];
  importedAt: string;
}

export type DatasetFormat = 'jsonl' | 'json' | 'csv';
export type DatasetSchema = 'alpaca' | 'sharegpt' | 'messages' | 'custom';

export interface DatasetProfile {
  format: DatasetFormat;
  schema: DatasetSchema;
  totalSamples: number;
  validSamples: number;
  fields: string[];
  charStats: { min: number; max: number; mean: number; p50: number; p95: number };
  detectedAt: string;
}

export interface ValidationIssue {
  kind:
    | 'invalid_json'
    | 'missing_field'
    | 'empty_content'
    | 'bad_role'
    | 'duplicate'
    | 'too_long'
    | 'unparsable';
  severity: 'error' | 'warn';
  count: number;
  message: string;
  /** 前若干个样本序号（0-based，便于 UI 定位） */
  samples: number[];
}

export interface DatasetValidationReport {
  datasetId: string;
  profile: DatasetProfile;
  issues: ValidationIssue[];
  /** 会阻断训练的 issue 数量 */
  blockingCount: number;
  checkedAt: string;
}

export interface PreviewRow {
  index: number;
  /** 归一化后的对话/指令视图；无法归一化时为 null */
  turns: { role: string; content: string }[] | null;
  text: string;
  truncated: boolean;
}

export interface DatasetPreview {
  datasetId: string;
  offset: number;
  limit: number;
  total: number;
  rows: PreviewRow[];
}

export interface DatasetVersionDTO {
  id: string;
  datasetId: string;
  version: number;
  path: string;
  trainPath: string | null;
  valPath: string | null;
  splitRatio: number;
  sampleCount: number;
  trainCount: number;
  valCount: number;
  checksum: string | null;
  tokenStats: TokenStats | null;
  createdAt: string;
}

export interface TokenStats {
  method: 'tokenizer' | 'heuristic' | 'unavailable';
  tokenizerPath: string | null;
  totalSamples: number;
  totalTokens: number | null;
  percentiles: { p50: number; p90: number; p99: number; max: number } | null;
  overLimitCount: number | null;
  limit: number;
  note: string;
}

/** 运行时内部探测结果（WSL 时来自发行版内部执行，非宿主推断） */
export interface RuntimeToolDTO {
  name: string;
  status: 'installed' | 'not_installed' | 'incompatible' | 'probe_failed' | 'inaccessible';
  version: string | null;
  path?: string;
  detail?: string;
}

export interface RuntimeProbeDTO {
  runtimeId: string;
  probedAt: string;
  distro: string | null;
  /** ok = 探测命令真的执行成功；failed = 探测本身失败（此时字段为空不代表"没有"） */
  status: 'ok' | 'failed';
  failureReason?: string;
  pythons: { path: string; version: string; majorMinor: string }[];
  uv: RuntimeToolDTO;
  pip: RuntimeToolDTO;
  torch: RuntimeToolDTO & { cudaAvailable: boolean | null; cudaVersion: string | null };
  engines: RuntimeToolDTO[];
  /** 可选依赖（bitsandbytes / accelerate / trl 等），能力判定依据 */
  packages?: RuntimeToolDTO[];
  gpu: { name: string; memoryTotalMiB: number } | null;
  home: string | null;
  warnings: string[];
}

export interface ExperimentRecordDTO {
  id: string;
  taskId: string;
  createdAt: string;
  modelName: string | null;
  datasetName: string | null;
  environmentName: string | null;
  runtimeId: string | null;
  method: string;
  preset: string;
  engine: string;
  config: Record<string, unknown>;
  finalLoss: number | null;
  bestEvalLoss: number | null;
  notes: string | null;
}

/* ------------------------------- Phase 4 评估 DTO ------------------------------- */

export type EvaluationState = 'CREATED' | 'RUNNING' | 'COMPLETED' | 'FAILED' | 'CANCELLED' | 'INTERRUPTED';

export interface EvalSampleResult {
  index: number;
  instruction: string;
  promptTokens: number;
  answerTokens: number;
  fullLoss: number;
  responseLoss: number;
}

export interface EvalVariantResult {
  variant: 'base' | 'adapter';
  samples: number;
  fullLoss: number;
  responseLoss: number;
  responsePpl: number;
  elapsed: number;
  perSample: EvalSampleResult[];
}

export interface EvalGeneration {
  variant: 'base' | 'adapter';
  index: number;
  instruction: string;
  generated: string;
}

export interface EvaluationResults {
  variants: EvalVariantResult[];
  generations: EvalGeneration[];
}

export interface EvaluationOptions {
  maxLen: number;
  genCount: number;
  compareBase: boolean;
}

export interface EvaluationDTO {
  id: string;
  taskId: string | null;
  modelId: string | null;
  environmentId: string | null;
  runtimeId: string | null;
  datasetVersionId: string | null;
  state: EvaluationState;
  modelName: string | null;
  datasetName: string | null;
  environmentName: string | null;
  /** runtime 视角路径（WSL 时为 Linux 路径） */
  adapterPath: string | null;
  evalPath: string | null;
  options: EvaluationOptions;
  results: EvaluationResults | null;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

/* ------------------------------- 运行模型（Playground） ------------------------------- */

export type RunnerState = 'LOADING' | 'READY' | 'BUSY' | 'FAILED' | 'CLOSED';

export interface RunnerParams {
  maxNewTokens: number;
  temperature: number;
  topP: number;
  repetitionPenalty: number;
  /** 上下文窗口（token）；实际生效值会被模型的 max_position_embeddings 夹住 */
  maxContext: number;
  template: 'auto' | 'chat' | 'alpaca';
}

export interface RunnerMessageDTO {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  createdAt: string;
  newTokens: number | null;
  promptTokens: number | null;
  elapsedSeconds: number | null;
  tokensPerSecond: number | null;
  template: string | null;
  stopped: boolean;
  error: string | null;
}

export interface RunnerSessionDTO {
  id: string;
  state: RunnerState;
  modelId: string;
  modelName: string;
  adapterModelId: string | null;
  adapterName: string | null;
  environmentId: string;
  runtimeId: string;
  /** runtime 视角的基座路径（WSL 时是 Linux 路径） */
  modelPath: string | null;
  system: string;
  params: RunnerParams;
  messages: RunnerMessageDTO[];
  /** 正在流式输出、尚未落定为消息的文本 */
  pending: string;
  pendingId: string | null;
  device: string | null;
  dtype: string;
  /** auto 解析后实际使用的模板 */
  templateUsed: string | null;
  hasChatTemplate: boolean | null;
  /** 最近一次生成实际送进模型的文本（模板错配的排查依据） */
  lastPrompt: string | null;
  loadSeconds: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  warnings: string[];
  createdAt: string;
  loadedAt: string | null;
  closedAt: string | null;
  logPath: string;
}
