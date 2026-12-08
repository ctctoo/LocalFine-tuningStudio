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
    this.seq += 1;
    const envelope: Envelope = {
      v: PROTOCOL_VERSION,
      event,
      ts: new Date().toISOString(),
      seq: this.seq,
      ...(taskId ? { task_id: taskId } : {}),
      payload,
    };
    this.ring.push(envelope);
    if (this.ring.length > this.ringSize) this.ring.shift();

    for (const sub of this.subscribers) {
      try {
        sub(envelope);
      } catch (e) {
        log.warn('subscriber threw', { error: (e as Error).message });
      }
    }
    return envelope;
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
