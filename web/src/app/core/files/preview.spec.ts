import { formatBytes, sniffPreview } from './preview';

const bytes = (...b: number[]): Uint8Array => Uint8Array.from([...b, ...new Array(16).fill(0)]);
const text = (s: string): Uint8Array => new TextEncoder().encode(s.padEnd(16, ' '));

describe('sniffPreview', () => {
  it('recognises the allowed image formats and PDF by their magic bytes', () => {
    expect(sniffPreview(bytes(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))).toEqual({
      kind: 'image',
      mime: 'image/png',
    });
    expect(sniffPreview(bytes(0xff, 0xd8, 0xff, 0xe0))).toEqual({
      kind: 'image',
      mime: 'image/jpeg',
    });
    expect(sniffPreview(text('GIF89a'))).toEqual({ kind: 'image', mime: 'image/gif' });
    expect(sniffPreview(text('RIFF\0\0\0\0WEBPVP8 '))).toEqual({
      kind: 'image',
      mime: 'image/webp',
    });
    expect(sniffPreview(text('%PDF-1.7'))).toEqual({ kind: 'pdf' });
  });

  it('never previews documents that could run script in the app origin', () => {
    for (const s of [
      '<svg xmlns="x">',
      '<!doctype html>',
      '<html><script>',
      '<?xml version=',
      'RIFF\0\0\0\0WAVE',
    ]) {
      expect(sniffPreview(text(s))).toEqual({ kind: 'none' });
    }
    expect(sniffPreview(new Uint8Array(0))).toEqual({ kind: 'none' });
  });

  it('formats sizes for people', () => {
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(1536)).toBe('1.5 KB');
    expect(formatBytes(25 * 1024 * 1024)).toBe('25 MB');
  });
});
