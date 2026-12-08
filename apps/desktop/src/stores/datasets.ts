import { defineStore } from 'pinia';
import type {
  DatasetDTO,
  DatasetPreview,
  DatasetProfile,
  DatasetValidationReport,
  DatasetVersionDTO,
  TokenStats,
  ValidationIssue,
} from '@ft/protocol';
import { ApiError, api } from '@/api/client';

interface DatasetState {
  items: DatasetDTO[];
  selectedId: string | null;
  profile: DatasetProfile | null;
  issues: ValidationIssue[];
  preview: DatasetPreview | null;
  versions: DatasetVersionDTO[];
  tokenStats: TokenStats | null;
  loading: boolean;
  busy: boolean;
  previewLoading: boolean;
  error: string | null;
}

export const useDatasetStore = defineStore('datasets', {
  state: (): DatasetState => ({
    items: [],
    selectedId: null,
    profile: null,
    issues: [],
    preview: null,
    versions: [],
    tokenStats: null,
    loading: false,
    busy: false,
    previewLoading: false,
    error: null,
  }),

  getters: {
    selected: (s) => s.items.find((d) => d.id === s.selectedId) ?? null,
    blockingIssues: (s) => s.issues.filter((i) => i.severity === 'error'),
    warningIssues: (s) => s.issues.filter((i) => i.severity === 'warn'),
    latestVersion: (s) => s.versions[0] ?? null,
  },

  actions: {
    async load(): Promise<void> {
      this.loading = true;
      try {
        const data = await api<{ datasets: DatasetDTO[] }>('/api/datasets');
        this.items = data.datasets;
        if (!this.selectedId && this.items.length > 0) this.selectedId = this.items[0]!.id;
      } catch (e) {
        this.error = (e as ApiError).message;
      } finally {
        this.loading = false;
      }
    },

    async importDataset(path: string, name?: string): Promise<DatasetValidationReport | null> {
      this.busy = true;
      this.error = null;
      try {
        const data = await api<{ dataset: DatasetDTO; report: DatasetValidationReport }>('/api/datasets/import', {
          method: 'POST',
          json: { path, ...(name ? { name } : {}) },
        });
        await this.load();
        this.selectedId = data.dataset.id;
        this.profile = data.report.profile;
        this.issues = data.report.issues;
        await Promise.all([this.loadPreview(data.dataset.id, 0), this.loadVersions(data.dataset.id)]);
        return data.report;
      } catch (e) {
        this.error = (e as ApiError).message;
        return null;
      } finally {
        this.busy = false;
      }
    },

    async select(id: string): Promise<void> {
      this.selectedId = id;
      this.tokenStats = null;
      await Promise.all([this.loadReport(id), this.loadPreview(id, 0), this.loadVersions(id)]);
    },

    async loadReport(id: string): Promise<void> {
      try {
        const data = await api<{ profile: DatasetProfile; issues: ValidationIssue[] }>(`/api/datasets/${id}/report`);
        this.profile = data.profile;
        this.issues = data.issues;
      } catch (e) {
        this.profile = null;
        this.issues = [];
        this.error = (e as ApiError).message;
      }
    },

    async revalidate(id: string): Promise<void> {
      this.busy = true;
      try {
        const report = await api<DatasetValidationReport>(`/api/datasets/${id}/validate`, { method: 'POST' });
        this.profile = report.profile;
        this.issues = report.issues;
        await this.load();
      } catch (e) {
        this.error = (e as ApiError).message;
      } finally {
        this.busy = false;
      }
    },

    async loadPreview(id: string, offset: number, limit = 20): Promise<void> {
      this.previewLoading = true;
      try {
        this.preview = await api<DatasetPreview>(`/api/datasets/${id}/preview?offset=${offset}&limit=${limit}`);
      } catch (e) {
        this.error = (e as ApiError).message;
      } finally {
        this.previewLoading = false;
      }
    },

    async loadVersions(id: string): Promise<void> {
      try {
        const data = await api<{ versions: DatasetVersionDTO[] }>(`/api/datasets/${id}/versions`);
        this.versions = data.versions;
      } catch {
        this.versions = [];
      }
    },

    async split(id: string, ratio: number, seed: number, targetFormat: 'auto' | 'alpaca' | 'sharegpt' = 'auto'): Promise<DatasetVersionDTO | null> {
      this.busy = true;
      this.error = null;
      try {
        const data = await api<{ version: DatasetVersionDTO }>(`/api/datasets/${id}/split`, {
          method: 'POST',
          json: { ratio, seed, targetFormat },
        });
        await this.loadVersions(id);
        return data.version;
      } catch (e) {
        this.error = (e as ApiError).message;
        return null;
      } finally {
        this.busy = false;
      }
    },

    async fetchTokenStats(id: string, modelId?: string, limit = 2048): Promise<void> {
      this.busy = true;
      try {
        this.tokenStats = await api<TokenStats>(`/api/datasets/${id}/token-stats`, {
          method: 'POST',
          json: { ...(modelId ? { modelId } : {}), limit },
        });
      } catch (e) {
        this.error = (e as ApiError).message;
      } finally {
        this.busy = false;
      }
    },
  },
});
