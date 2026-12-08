import type { TaskState } from './dto.js';

/**
 * 任务状态机（唯一事实来源，Core 与 UI 共用）。
 * 注意：CANCELLED 只能从非终态进入；COMPLETED/FAILED/CANCELLED 为终态，
 * 但允许 RESUMABLE 场景从 FAILED/CANCELLED 经显式 resume 回到 QUEUED。
 */
export const TASK_TRANSITIONS: Record<TaskState, TaskState[]> = {
  CREATED: ['VALIDATING', 'CANCELLED'],
  VALIDATING: ['QUEUED', 'FAILED', 'CANCELLED'],
  QUEUED: ['RUNNING', 'FAILED', 'CANCELLED'],
  RUNNING: ['CHECKPOINTING', 'COMPLETED', 'FAILED', 'CANCELLED', 'INTERRUPTED'],
  CHECKPOINTING: ['RUNNING', 'FAILED', 'CANCELLED', 'INTERRUPTED'],
  COMPLETED: [],
  FAILED: ['QUEUED'],
  CANCELLED: ['QUEUED'],
  INTERRUPTED: ['QUEUED', 'FAILED', 'CANCELLED'],
};

export const TERMINAL_STATES: ReadonlySet<TaskState> = new Set<TaskState>(['COMPLETED', 'FAILED', 'CANCELLED']);

export function canTransition(from: TaskState, to: TaskState): boolean {
  if (from === to) return false;
  return (TASK_TRANSITIONS[from] ?? []).includes(to);
}

export function isTerminal(state: TaskState): boolean {
  return TERMINAL_STATES.has(state);
}

export class IllegalTransitionError extends Error {
  constructor(readonly from: TaskState, readonly to: TaskState) {
    super(`非法任务状态跃迁: ${from} -> ${to}`);
    this.name = 'IllegalTransitionError';
  }
}
