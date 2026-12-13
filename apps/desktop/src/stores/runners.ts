import { defineStore } from 'pinia';
import type { RunnerParams, RunnerSessionDTO } from '@ft/protocol';
import { ApiError, api } from '@/api/client';
import { onLiveEvent } from '@/utils/live-events';

interface RunnerStatePayload {
  runnerId: string;
  state: RunnerSessionDTO['state'];
  device?: string | null;
  templateUsed?: string | null;
  pending?: string;
  pendingId?: string | null;
  errorCode?: string | null;
  errorMessage?: string | null;
  warnings?: string[];
  params?: RunnerParams;
  loadSeconds?: number | null;
}

interface RunnerDeltaPayload {
  runnerId: string;
  messageId: string | null;
  text: string;
}

interface RunnerMessagePayload {
  runnerId: string;
  message: RunnerSessionDTO['messages'][number];
}

interface StoreState {
  items: RunnerSessionDTO[];
  activeId: string | null;
  loading: boolean;
  busy: boolean;
  error: string | null;
}

/** 模块级：WS 订阅只装一次，切页面后仍继续接收，回来时不丢状态。 */
let subscribed = false;

export const useRunnerStore = defineStore('runners', {
  state: (): StoreState => ({ items: [], activeId: null, loading: false, busy: false, error: null }),

  getters: {
    active: (s) => s.items.find((r) => r.id === s.activeId) ?? null,
    live: (s) => s.items.filter((r) => r.state === 'READY' || r.state === 'BUSY' || r.state === 'LOADING'),
    loadingAny: (s) => s.items.some((r) => r.state === 'LOADING'),
  },

  actions: {
    attach(): void {
      if (subscribed) return;
      subscribed = true;
      onLiveEvent((event, payload) => {
        if (event === 'runner_state') this.applyState(payload as RunnerStatePayload);
        else if (event === 'runner_delta') this.applyDelta(payload as RunnerDeltaPayload);
        else if (event === 'runner_message') this.applyMessage(payload as RunnerMessagePayload);
      });
    },

    async load(): Promise<void> {
      this.loading = true;
      try {
        const data = await api<{ runners: RunnerSessionDTO[] }>('/api/runners');
        const keep = new Map(this.items.map((r) => [r.id, r.pending]));
        this.items = data.runners.map((r) => {
          const local = keep.get(r.id);
          // 列表接口不含流式中文本，别把正在打字的内容抹掉
          return local && r.state === 'BUSY' ? { ...r, pending: local } : r;
        });
        if (!this.activeId || !this.items.some((r) => r.id === this.activeId)) {
          const live = this.items.find((r) => r.state !== 'CLOSED');
          this.activeId = live?.id ?? this.items[0]?.id ?? null;
        }
      } catch (e) {
        this.error = (e as ApiError).message;
      } finally {
        this.loading = false;
      }
    },

    async create(input: {
      modelId: string;
      adapterModelId?: string;
      environmentId?: string;
      system?: string;
      params?: Partial<RunnerParams>;
      dtype?: 'bfloat16' | 'float16' | 'float32';
    }): Promise<RunnerSessionDTO | null> {
      this.busy = true;
      this.error = null;
      try {
        const data = await api<{ runner: RunnerSessionDTO }>('/api/runners', { method: 'POST', json: input });
        this.merge(data.runner);
        this.activeId = data.runner.id;
        return data.runner;
      } catch (e) {
        this.error = (e as ApiError).message;
        throw e;
      } finally {
        this.busy = false;
      }
    },

    async send(content: string): Promise<void> {
      const id = this.activeId;
      if (!id) return;
      this.busy = true;
      this.error = null;
      try {
        const data = await api<{ runner: RunnerSessionDTO }>(`/api/runners/${encodeURIComponent(id)}/messages`, {
          method: 'POST',
          json: { content },
        });
        this.merge(data.runner);
      } catch (e) {
        this.error = (e as ApiError).message;
        throw e;
      } finally {
        this.busy = false;
      }
    },

    async stop(): Promise<void> {
      const id = this.activeId;
      if (!id) return;
      try {
        const data = await api<{ runner: RunnerSessionDTO }>(`/api/runners/${encodeURIComponent(id)}/stop`, { method: 'POST' });
        this.merge(data.runner);
      } catch (e) {
        this.error = (e as ApiError).message;
      }
    },

    async reset(): Promise<void> {
      const id = this.activeId;
      if (!id) return;
      try {
        const data = await api<{ runner: RunnerSessionDTO }>(`/api/runners/${encodeURIComponent(id)}/reset`, { method: 'POST' });
        this.merge(data.runner);
      } catch (e) {
        this.error = (e as ApiError).message;
      }
    },

    async update(patch: { system?: string; params?: Partial<RunnerParams> }): Promise<void> {
      const id = this.activeId;
      if (!id) return;
      try {
        const data = await api<{ runner: RunnerSessionDTO }>(`/api/runners/${encodeURIComponent(id)}`, { method: 'PATCH', json: patch });
        this.merge(data.runner);
      } catch (e) {
        this.error = (e as ApiError).message;
      }
    },

    async close(id?: string): Promise<void> {
      const target = id ?? this.activeId;
      if (!target) return;
      try {
        const data = await api<{ runner: RunnerSessionDTO }>(`/api/runners/${encodeURIComponent(target)}`, { method: 'DELETE' });
        this.merge(data.runner);
      } catch (e) {
        this.error = (e as ApiError).message;
      }
    },

    /* ------------------------------ 事件合并 ------------------------------ */

    applyState(payload: RunnerStatePayload): void {
      const item = this.items.find((r) => r.id === payload.runnerId);
      if (!item) {
        // 别的客户端新建了会话，拉一次列表补齐
        void this.load();
        return;
      }
      item.state = payload.state;
      if (payload.device !== undefined) item.device = payload.device;
      if (payload.templateUsed !== undefined) item.templateUsed = payload.templateUsed;
      if (payload.params) item.params = payload.params;
      if (payload.loadSeconds !== undefined) item.loadSeconds = payload.loadSeconds;
      if (Array.isArray(payload.warnings)) item.warnings = payload.warnings;
      item.errorCode = payload.errorCode ?? null;
      item.errorMessage = payload.errorMessage ?? null;
      if (payload.state === 'BUSY') {
        item.pendingId = payload.pendingId ?? item.pendingId;
        // state 事件可能晚于 delta 到达：本地已累积的内容更完整，不回退
        if (!item.pending && payload.pending) item.pending = payload.pending;
      } else {
        item.pending = '';
        item.pendingId = null;
      }
    },

    applyDelta(payload: RunnerDeltaPayload): void {
      const item = this.items.find((r) => r.id === payload.runnerId);
      if (!item) return;
      if (payload.messageId && item.pendingId && payload.messageId !== item.pendingId) {
        // 新一轮开始，旧残留在界面上没有意义
        item.pending = '';
      }
      if (payload.messageId) item.pendingId = payload.messageId;
      item.pending += payload.text;
    },

    applyMessage(payload: RunnerMessagePayload): void {
      const item = this.items.find((r) => r.id === payload.runnerId);
      if (!item) return;
      const index = item.messages.findIndex((m) => m.id === payload.message.id);
      if (index >= 0) item.messages[index] = payload.message;
      else item.messages.push(payload.message);
      item.pending = '';
      item.pendingId = null;
      if (item.state === 'BUSY') item.state = 'READY';
    },

    merge(snapshot: RunnerSessionDTO): void {
      const local = this.items.find((r) => r.id === snapshot.id);
      if (!local) {
        this.items.unshift(snapshot);
        return;
      }
      const keepPending =
        local.pendingId === snapshot.pendingId && local.pending.length > snapshot.pending.length
          ? local.pending
          : snapshot.pending;
      Object.assign(local, snapshot);
      local.pending = keepPending;
    },
  },
});
