import { describe, expect, it } from 'vitest';
import { decodeCliBuffer } from './exec.js';

const utf16le = (text: string): Buffer => Buffer.from(text, 'utf16le');

describe('decodeCliBuffer', () => {
  it('解码 UTF-16LE（wsl -l -v 的实际输出格式）', () => {
    const buf = utf16le('  NAME  STATE  VERSION\r\n* Ubuntu  Running  2\r\n');
    const text = decodeCliBuffer(buf);
    expect(text).toContain('Ubuntu');
    expect(text).toContain('VERSION');
  });

  it('带 BOM 的 UTF-16LE', () => {
    const buf = Buffer.concat([Buffer.from([0xff, 0xfe]), utf16le('Ubuntu')]);
    expect(decodeCliBuffer(buf)).toBe('Ubuntu');
  });

  it('普通 UTF-8 不受影响', () => {
    expect(decodeCliBuffer(Buffer.from('NVIDIA GeForce RTX 4070', 'utf8'))).toBe('NVIDIA GeForce RTX 4070');
  });

  it('空缓冲返回空串', () => {
    expect(decodeCliBuffer(Buffer.alloc(0))).toBe('');
  });
});
