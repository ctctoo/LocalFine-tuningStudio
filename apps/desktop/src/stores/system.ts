import { defineStore } from 'pinia';
import type { ProbeReport, RuntimeDTO, TaskDTO } from '@ft/protocol';
import { ApiError, EventSocket, api, type BootstrapInfo, type SocketState } from '@/api/client';
import { publishLiveEvent } from '@/utils/live-events';
import { useEnvironmentStore } from './environments';

interface SystemState {
  coreInfo: BootstrapInfo | null;
  coreOnline: boolean;
  socketState: SocketState;
  socketDetail: string;
  report: ProbeReport | null;
  runtimes: RuntimeDTO[];
  tasks: TaskDTO[];
  loadingProbe: boolean;
  refreshing: boolean;
  error: string | null;
  probeStep: string | null;
  worker: { state: string; pid: number | null } | null;
  lastEventAt: string | null;
}

let socket: EventSocket | null = null;

export const useSystemStore = defineStore('system', {
  state: (): SystemState => ({
    coreInfo: null,
    coreOnline: false,
    socketState: 'closed',
    socketDetail: '',
    report: null,
    runtimes: [],
    tasks: [],
    loadingProbe: false,
    refreshing: false,
    error: null,
    probeStep: null,
    worker: null,
    lastEventAt: null,
  }),

  getters: {
    gpu: (s) => s.report?.gpu.value?.[0] ?? null,
    osCaption: (s) => s.report?.os.value?.caption ?? '未知系统',
    pythonVersions: (s) => (s.report?.pythons.value ?? []).map((p) => p.version),
    connected: (s) => s.socketState === 'open',
    warnings: (s) => s.report?.warnings ?? [],
    availableRuntimes: (s) => s.runtimes.filter((r) => r.available),
  },

  actions: {
    async bootstrap(): Promise<void> {
      try {
        this.coreInfo = await api<BootstrapInfo>('/api/bootstrap');
        this.coreOnline = true;
        this.connect();
        await this.loadReport();
        await useEnvironmentStore().load();
      } catch (e) {
        this.coreOnline = false;
        this.error = (e as ApiError).message;
      }
    },

    async loadReport(): Promise<void> {
      this.loadingProbe = true;
      this.error = null;
      try {
        const data = await api<{ report: ProbeReport; runtimes: RuntimeDTO[] }>('/api/probes/report');
        this.report = data.report;
        this.runtimes = data.runtimes;
      } catch (e) {
        this.error = (e as ApiError).message;
      } finally {
        this.loadingProbe = false;
      }
    },

    async refreshProbe(scope: 'all' | 'os' | 'gpu' | 'python' | 'wsl' | 'disk' = 'all'): Promise<void> {
      this.refreshing = true;
      this.error = null;
      try {
        const data = await api<{ report: ProbeReport; runtimes: RuntimeDTO[] }>('/api/probes/refresh', {
          method: 'POST',
          json: { scope },
        });
        this.report = data.report;
        this.runtimes = data.runtimes;
      } catch (e) {
        this.error = (e as ApiError).message;
      } finally {
        this.refreshing = false;
        this.probeStep = null;
      }
    },

    connect(): void {
      if (!this.coreInfo || socket) return;
      socket = new EventSocket(this.coreInfo.token, {
        onState: (state, detail) => {
          this.socketState = state;
          this.socketDetail = detail ?? '';
        },
        onSnapshot: (payload) => {
          if (payload.probes) this.report = payload.probes as ProbeReport;
          if (Array.isArray(payload.runtimes)) this.runtimes = payload.runtimes as RuntimeDTO[];
          if (Array.isArray(payload.tasks)) this.tasks = payload.tasks as TaskDTO[];
          this.lastEventAt = new Date().toISOString();
        },
        onEvent: (event, payload) => {
          this.lastEventAt = new Date().toISOString();
          this.handleEvent(event, payload);
        },
      });
      socket.connect();
    },

    handleEvent(event: string, payload: unknown): void {
      const envStore = useEnvironmentStore();
      publishLiveEvent(event, payload);
      switch (event) {
        case 'probe_started':
          this.loadingProbe = true;
          break;
        case 'probe_progress':
          this.probeStep = (payload as { step?: string }).step ?? null;
          break;
        case 'probe_result': {
          const p = payload as { report?: ProbeReport; runtimes?: RuntimeDTO[] };
          if (p.report) this.report = p.report;
          if (p.runtimes) this.runtimes = p.runtimes;
          this.loadingProbe = false;
          this.probeStep = null;
          break;
        }
        case 'probe_failed':
          this.loadingProbe = false;
          this.error = (payload as { message?: string }).message ?? '探测失败';
          break;
        case 'env_created':
        case 'env_deleted':
        case 'env_verify_result':
          void envStore.load();
          break;
        case 'env_progress':
          envStore.applyProgress(payload as { environmentId: string; phase: string; detail: string });
          break;
        case 'worker_started':
        case 'worker_exit':
          void this.loadWorkerStatus();
          break;
        case 'task_state_changed':
        case 'task_progress':
          void this.loadTasks();
          break;
        case 'error':
          this.error = (payload as { message?: string }).message ?? 'Core 报告错误';
          break;
        default:
          break;
      }
    },

    async loadTasks(): Promise<void> {
      try {
        const data = await api<{ tasks: TaskDTO[] }>('/api/tasks');
        this.tasks = data.tasks;
      } catch {
        /* 任务列表属于非关键路径 */
      }
    },

    async loadWorkerStatus(): Promise<void> {
      try {
        const data = await api<{ state: string; pid: number | null }>('/api/worker/status');
        this.worker = { state: data.state, pid: data.pid };
      } catch {
        this.worker = null;
      }
    },

    async startWorker(environmentId?: string): Promise<string> {
      const data = await api<{ pythonPath: string; runtimeId: string }>('/api/worker/start', {
        method: 'POST',
        json: environmentId ? { environmentId } : {},
      });
      await this.loadWorkerStatus();
      return data.pythonPath;
    },

    async pingWorker(): Promise<boolean> {
      const data = await api<{ pong: unknown }>('/api/worker/ping', { method: 'POST' });
      return Boolean(data.pong);
    },

    async stopWorker(): Promise<void> {
      await api('/api/worker/stop', { method: 'POST' });
      await this.loadWorkerStatus();
    },

    disconnect(): void {
      socket?.close();
      socket = null;
    },
  },
});
