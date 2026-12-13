import type { Envelope } from '@ft/protocol';
import { PROTOCOL_VERSION } from '@ft/protocol';
import { createLogger } from '../logger.js';

const log = createLogger('events');

export type Subscriber = (envelope: Envelope) => void;

/** 事件总线：单调 seq + 环形缓冲（供断线重连补发）。 */
export class EventBus {
  private seq = 0;
  private readonly ring: Envelope[] = [];
  private readonly subscribers = new Set<Subscriber>();

  constructor(private readonly ringSize = 500) {}

  get lastSeq(): number {
    return this.seq;
  }

  emit(event: string, payload: unknown, taskId?: string): Envelope {
    const envelope = this.build(event, payload, taskId);
    this.ring.push(envelope);
    if (this.ring.length > this.ringSize) this.ring.shift();
    this.dispatch(envelope);
    return envelope;
  }

  /**
   * 高频、可丢弃的事件（例如流式 token）。
   * 不进环形缓冲：否则一次长对话就能把训练进度等关键事件挤出补发窗口。
   */
  emitEphemeral(event: string, payload: unknown, taskId?: string): Envelope {
    const envelope = this.build(event, payload, taskId);
    this.dispatch(envelope);
    return envelope;
  }

  private build(event: string, payload: unknown, taskId?: string): Envelope {
    this.seq += 1;
    return {
      v: PROTOCOL_VERSION,
      event,
      ts: new Date().toISOString(),
      seq: this.seq,
      ...(taskId ? { task_id: taskId } : {}),
      payload,
    };
  }

  private dispatch(envelope: Envelope): void {
    for (const sub of this.subscribers) {
      try {
        sub(envelope);
      } catch (e) {
        log.warn('subscriber threw', { error: (e as Error).message });
      }
    }
  }

  subscribe(fn: Subscriber): () => void {
    this.subscribers.add(fn);
    return () => this.subscribers.delete(fn);
  }

  /** 重放 since 之后的事件；since 过旧则返回全部可用缓冲。 */
  historySince(since: number): Envelope[] {
    if (!Number.isFinite(since) || since < 0) return [...this.ring];
    return this.ring.filter((e) => (e.seq ?? 0) > since);
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }
}
