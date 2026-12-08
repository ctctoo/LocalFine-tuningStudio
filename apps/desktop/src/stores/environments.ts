import { defineStore } from 'pinia';
import type { EnvironmentDTO } from '@ft/protocol';
import { ApiError, api } from '@/api/client';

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

interface EnvState {
  items: EnvironmentDTO[];
  loading: boolean;
  creating: boolean;
  busyId: string | null;
  progress: Record<string, { phase: string; detail: string }>;
  verify: Record<string, VerifyResult>;
  error: string | null;
}

export const useEnvironmentStore = defineStore('environments', {
  state: (): EnvState => ({
    items: [],
    loading: false,
    creating: false,
    busyId: null,
    progress: {},
    verify: {},
    error: null,
  }),

  getters: {
    byRuntime: (s) => (runtimeId: string) => s.items.filter((e) => e.runtimeId === runtimeId),
    ready: (s) => s.items.filter((e) => e.status === 'ready'),
    broken: (s) => s.items.filter((e) => e.status === 'broken'),
  },

  actions: {
    async load(): Promise<void> {
      this.loading = true;
      try {
        const data = await api<{ environments: EnvironmentDTO[] }>('/api/environments');
        this.items = data.environments;
      } catch (e) {
        this.error = (e as ApiError).message;
      } finally {
        this.loading = false;
      }
    },

    async create(input: { runtimeId: string; name: string; pythonVersion?: string; packages?: string[] }): Promise<EnvironmentDTO | null> {
      this.creating = true;
      this.error = null;
      try {
        const data = await api<{ environment: EnvironmentDTO }>('/api/environments', { method: 'POST', json: input });
        await this.load();
        return data.environment;
      } catch (e) {
        this.error = (e as ApiError).message;
        return null;
      } finally {
        this.creating = false;
      }
    },

    async attach(input: { path: string; distro?: string; runtimeId?: string; name?: string }): Promise<EnvironmentDTO | null> {
      this.creating = true;
      this.error = null;
      try {
        const data = await api<{ environment: EnvironmentDTO }>('/api/environments/attach', {
          method: 'POST',
          json: input,
        });
        await this.load();
        return data.environment;
      } catch (e) {
        this.error = (e as ApiError).message;
        return null;
      } finally {
        this.creating = false;
      }
    },

    async remove(id: string): Promise<boolean> {
      this.busyId = id;
      try {
        await api(`/api/environments/${id}?files=1`, { method: 'DELETE' });
        await this.load();
        return true;
      } catch (e) {
        this.error = (e as ApiError).message;
        return false;
      } finally {
        this.busyId = null;
      }
    },

    async verifyEnv(id: string): Promise<VerifyResult | null> {
      this.busyId = id;
      try {
        const result = await api<VerifyResult>(`/api/environments/${id}/verify`, { method: 'POST' });
        this.verify[id] = result;
        return result;
      } catch (e) {
        this.error = (e as ApiError).message;
        return null;
      } finally {
        this.busyId = null;
      }
    },

    async install(id: string, packages: string[]): Promise<boolean> {
      this.busyId = id;
      this.error = null;
      try {
        const result = await api<VerifyResult>(`/api/environments/${id}/install`, { method: 'POST', json: { packages } });
        this.verify[id] = result;
        await this.load();
        return true;
      } catch (e) {
        this.error = (e as ApiError).message;
        return false;
      } finally {
        this.busyId = null;
      }
    },

    applyProgress(payload: { environmentId: string; phase: string; detail: string }): void {
      this.progress[payload.environmentId] = { phase: payload.phase, detail: payload.detail };
    },
  },
});
