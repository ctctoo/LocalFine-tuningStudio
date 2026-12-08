import { defineStore } from 'pinia';
import type { ModelDetailDTO } from '@ft/protocol';
import { ApiError, api } from '@/api/client';

interface ModelState {
  items: ModelDetailDTO[];
  loading: boolean;
  busy: boolean;
  error: string | null;
  lastImport: ModelDetailDTO | null;
}

export const useModelStore = defineStore('models', {
  state: (): ModelState => ({ items: [], loading: false, busy: false, error: null, lastImport: null }),

  getters: {
    bases: (s) => s.items.filter((m) => m.kind === 'base' || m.kind === 'quantized'),
    adapters: (s) => s.items.filter((m) => m.kind === 'lora_adapter'),
  },

  actions: {
    async load(): Promise<void> {
      this.loading = true;
      try {
        const data = await api<{ models: ModelDetailDTO[] }>('/api/models');
        this.items = data.models;
      } catch (e) {
        this.error = (e as ApiError).message;
      } finally {
        this.loading = false;
      }
    },

    async importModel(path: string, name?: string, distro?: string): Promise<ModelDetailDTO | null> {
      this.busy = true;
      this.error = null;
      try {
        const data = await api<{ model: ModelDetailDTO }>('/api/models/import', {
          method: 'POST',
          json: { path, ...(name ? { name } : {}), ...(distro ? { distro } : {}) },
        });
        this.lastImport = data.model;
        await this.load();
        return data.model;
      } catch (e) {
        this.error = (e as ApiError).message;
        return null;
      } finally {
        this.busy = false;
      }
    },

    async reimport(id: string): Promise<boolean> {
      this.busy = true;
      try {
        await api(`/api/models/${id}/reimport`, { method: 'POST' });
        await this.load();
        return true;
      } catch (e) {
        this.error = (e as ApiError).message;
        return false;
      } finally {
        this.busy = false;
      }
    },

    async remove(id: string): Promise<boolean> {
      this.busy = true;
      try {
        await api(`/api/models/${id}`, { method: 'DELETE' });
        await this.load();
        return true;
      } catch (e) {
        this.error = (e as ApiError).message;
        return false;
      } finally {
        this.busy = false;
      }
    },
  },
});
