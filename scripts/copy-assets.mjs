// 把非 TS 资源（SQL 迁移）复制到 dist，保证 dev 与 build 行为一致。
import { cpSync, existsSync, mkdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'apps/host/src/store/migrations');
const dest = path.join(root, 'apps/host/dist/store/migrations');

if (!existsSync(src)) {
  console.error(`[copy-assets] 迁移目录不存在: ${src}`);
  process.exit(1);
}
mkdirSync(dest, { recursive: true });
cpSync(src, dest, { recursive: true });
console.log(`[copy-assets] migrations -> ${path.relative(root, dest)}`);
