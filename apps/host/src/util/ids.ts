import { randomUUID } from 'node:crypto';

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // Crockford base32, 无易混字符

/** 单调 ULID（时间有序，便于主键排序与分页）。 */
export function ulid(now = Date.now()): string {
  let time = '';
  let t = now;
  for (let i = 0; i < 10; i++) {
    time = ALPHABET[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const rand = new Uint8Array(16);
  globalThis.crypto.getRandomValues(rand);
  let suffix = '';
  for (let i = 0; i < 16; i++) {
    suffix += ALPHABET[(rand[i] ?? 0) % 32];
  }
  return time + suffix;
}

export const newId = (prefix: string) => `${prefix}_${ulid()}`;
export const shortId = () => randomUUID().slice(0, 8);
