import type { Config } from 'tailwindcss';

export default {
  content: ['./index.html', './src/**/*.{vue,ts}'],
  darkMode: 'class',
  theme: {
    extend: {
      colors: {
        surface: 'rgb(var(--ft-surface) / <alpha-value>)',
        elevated: 'rgb(var(--ft-elevated) / <alpha-value>)',
        line: 'rgb(var(--ft-line) / <alpha-value>)',
        ink: 'rgb(var(--ft-ink) / <alpha-value>)',
        muted: 'rgb(var(--ft-muted) / <alpha-value>)',
        accent: 'rgb(var(--ft-accent) / <alpha-value>)',
        ok: 'rgb(var(--ft-ok) / <alpha-value>)',
        warn: 'rgb(var(--ft-warn) / <alpha-value>)',
        bad: 'rgb(var(--ft-bad) / <alpha-value>)',
        info: 'rgb(var(--ft-info) / <alpha-value>)',
      },
      fontFamily: {
        sans: ['Inter', 'system-ui', 'Segoe UI', 'Microsoft YaHei', 'sans-serif'],
        mono: ['JetBrains Mono', 'Cascadia Code', 'Consolas', 'monospace'],
      },
      fontSize: {
        '2xs': ['11px', '14px'],
      },
      borderRadius: {
        card: '10px',
      },
    },
  },
  plugins: [],
} satisfies Config;
