import { defineStore } from 'pinia';

export type Theme = 'light' | 'dark';

const STORAGE_KEY = 'ft.theme';

function applyTheme(theme: Theme): void {
  const root = document.documentElement;
  root.classList.toggle('dark', theme === 'dark');
  root.style.colorScheme = theme;
}

export interface Toast {
  id: number;
  tone: 'ok' | 'warn' | 'bad' | 'info';
  message: string;
  detail?: string;
}

let toastSeq = 0;

export const useUiStore = defineStore('ui', {
  state: () => ({
    theme: (localStorage.getItem(STORAGE_KEY) as Theme) ?? 'dark',
    toasts: [] as Toast[],
    sidebarCollapsed: false,
  }),

  actions: {
    initTheme(): void {
      applyTheme(this.theme);
    },
    toggleTheme(): void {
      this.theme = this.theme === 'dark' ? 'light' : 'dark';
      localStorage.setItem(STORAGE_KEY, this.theme);
      applyTheme(this.theme);
    },
    toast(tone: Toast['tone'], message: string, detail?: string): void {
      const id = ++toastSeq;
      this.toasts.push({ id, tone, message, ...(detail ? { detail } : {}) });
      window.setTimeout(() => this.dismiss(id), 6000);
    },
    dismiss(id: number): void {
      this.toasts = this.toasts.filter((t) => t.id !== id);
    },
  },
});
