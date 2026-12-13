import { z } from 'zod';

export const PROTOCOL_VERSION = 1;

export const WORKER_EVENTS = [
  'worker_ready',
  'worker_pong',
  'environment_check',
  'probe_result',
  'command_accepted',
  'command_rejected',
  'task_created',
  'task_started',
  'training_progress',
  'training_log',
  'checkpoint_saved',
  'task_completed',
  'task_failed',
  'task_cancelled',
  'eval_started',
  'eval_log',
  'eval_result',
  'eval_generation',
  'eval_completed',
  'eval_failed',
  'eval_cancelled',
] as const;
export type WorkerEventName = (typeof WORKER_EVENTS)[number];

/** Core → UI 额外事件（Worker 不会发出）。 */
export const HOST_EVENTS = [
  'core_ready',
  'core_snapshot',
  'probe_started',
  'probe_result',
  'probe_failed',
  'env_created',
  'env_deleted',
  'env_verify_result',
  'env_progress',
  'worker_started',
  'worker_exit',
  'task_state_changed',
  'task_progress',
  'task_log',
  'eval_state_changed',
  'checkpoint_saved',
  'runner_state',
  'runner_delta',
  'runner_message',
  'error',
] as const;
export type HostEventName = (typeof HOST_EVENTS)[number];

export interface Envelope<P = unknown> {
  v: number;
  event: string;
  ts: string;
  seq: number;
  task_id?: string;
  payload: P;
}

export function makeEnvelope<P>(event: string, payload: P, seq: number, taskId?: string): Envelope<P> {
  return {
    v: PROTOCOL_VERSION,
    event,
    ts: new Date().toISOString(),
    seq,
    ...(taskId ? { task_id: taskId } : {}),
    payload,
  };
}

const Base = z.object({
  v: z.number().int().optional(),
  event: z.string().min(1),
  ts: z.string().optional(),
  seq: z.number().int().optional(),
  task_id: z.string().optional(),
  payload: z.unknown().optional(),
});

export const WorkerReadySchema = Base.extend({
  event: z.literal('worker_ready'),
  payload: z.object({
    pid: z.number().int().optional(),
    python: z.string(),
    version: z.string(),
    worker_version: z.string(),
    capabilities: z.array(z.string()).optional(),
  }),
});

export const EnvironmentCheckSchema = Base.extend({
  event: z.literal('environment_check'),
  payload: z.object({
    checks: z.array(
      z.object({
        name: z.string(),
        status: z.enum(['not_installed', 'installed', 'incompatible', 'probe_failed', 'inaccessible']),
        version: z.string().nullable().optional(),
        detail: z.string().optional(),
      }),
    ),
  }),
});

export const TrainingProgressSchema = Base.extend({
  event: z.literal('training_progress'),
  payload: z.object({
    step: z.number(),
    total_steps: z.number().optional(),
    loss: z.number().nullable().optional(),
    eval_loss: z.number().nullable().optional(),
    lr: z.number().nullable().optional(),
    epoch: z.number().nullable().optional(),
    speed: z.number().nullable().optional(),
    gpu_util: z.number().nullable().optional(),
    gpu_mem_mb: z.number().nullable().optional(),
  }),
});

export const TrainingLogSchema = Base.extend({
  event: z.literal('training_log'),
  payload: z.object({
    level: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
    message: z.string(),
    source: z.string().optional(),
  }),
});

export const CheckpointSavedSchema = Base.extend({
  event: z.literal('checkpoint_saved'),
  payload: z.object({
    path: z.string(),
    step: z.number().int(),
    kind: z.enum(['full', 'adapter']),
    resumable: z.boolean().default(true),
    size_bytes: z.number().int().optional(),
  }),
});

export const TaskCompletedSchema = Base.extend({
  event: z.literal('task_completed'),
  payload: z.object({
    final_loss: z.number().nullable().optional(),
    best_eval_loss: z.number().nullable().optional(),
    artifacts: z.array(z.object({ path: z.string(), kind: z.string(), size_bytes: z.number().int().optional() })).optional(),
  }),
});

export const TaskFailedSchema = Base.extend({
  event: z.literal('task_failed'),
  payload: z.object({
    error_code: z.string(),
    message: z.string(),
    traceback: z.string().optional(),
  }),
});

export const CommandRejectedSchema = Base.extend({
  event: z.literal('command_rejected'),
  payload: z.object({
    of: z.string().optional(),
    error_code: z.string(),
    message: z.string(),
  }),
});

/** 严格校验关键事件；其他事件放行但保留原始结构。 */
export const CRITICAL_EVENT_SCHEMAS: Record<string, z.ZodTypeAny> = {
  worker_ready: WorkerReadySchema,
  environment_check: EnvironmentCheckSchema,
  training_progress: TrainingProgressSchema,
  training_log: TrainingLogSchema,
  checkpoint_saved: CheckpointSavedSchema,
  task_completed: TaskCompletedSchema,
  task_failed: TaskFailedSchema,
  command_rejected: CommandRejectedSchema,
};

export type ValidationResult =
  | { ok: true; envelope: Envelope }
  | { ok: false; reason: string; raw: string };

/** 行协议解码：解析 JSON → 版本检查 → 关键事件 schema 校验。 */
export function decodeWorkerLine(line: string): ValidationResult {
  const trimmed = line.trim();
  if (!trimmed) return { ok: false, reason: 'empty line', raw: line };
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (e) {
    return { ok: false, reason: `invalid json: ${(e as Error).message}`, raw: trimmed };
  }
  if (typeof parsed !== 'object' || parsed === null) {
    return { ok: false, reason: 'not an object', raw: trimmed };
  }
  const env = parsed as Envelope;
  if (typeof env.event !== 'string') {
    return { ok: false, reason: 'missing event name', raw: trimmed };
  }
  if (env.v !== undefined && env.v !== PROTOCOL_VERSION) {
    return { ok: false, reason: `protocol version ${env.v} != ${PROTOCOL_VERSION}`, raw: trimmed };
  }
  const schema = CRITICAL_EVENT_SCHEMAS[env.event];
  if (schema) {
    const res = schema.safeParse(parsed);
    if (!res.success) {
      return { ok: false, reason: `schema: ${res.error.issues.map((i) => i.path.join('.')).join(',')}`, raw: trimmed };
    }
  }
  return { ok: true, envelope: env };
}
