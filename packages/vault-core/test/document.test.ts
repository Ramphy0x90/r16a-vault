import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';

import vectors from '../../../shared/crypto-test-vectors.json';

import { loadSodium, type Sodium } from '../src/sodium';
import { CryptoError, encodeUtf8, open, sealWithNonce } from '../src/protocol';
import {
  FILE_CHUNK_BYTES,
  FILE_CHUNK_CT_BYTES,
  FileContentDecoder,
  FileContentEncoder,
  fileContentAd,
  fileContentLength,
  fileKeyAad,
  fileMetaAad,
  newFileKey,
  noteAad,
  openFileContent,
  openFileMeta,
  openNoteMeta,
  openNoteSecret,
  sealFileContent,
  sealFileMeta,
  sealNote,
  unwrapFileKey,
  wrapFileKey,
} from '../src/document';

const hex = (u8: Uint8Array): string =>
  Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('');
const unhex = (h: string): Uint8Array =>
  Uint8Array.from(h.match(/../g) ?? [], (b) => parseInt(b, 16));
const sha256 = (u8: Uint8Array): string => createHash('sha256').update(u8).digest('hex');
const readBin = (rel: string): Uint8Array =>
  new Uint8Array(readFileSync(join(__dirname, '../../../shared', rel)));
const rulePlain = (len: number): Uint8Array =>
  Uint8Array.from({ length: len }, (_, i) => (i * 31 + 7) & 0xff);

describe('documents against shared vectors', () => {
  let sodium: Sodium;
  const vaultKey = unhex(vectors.note.vaultKeyHex);
  const fc = vectors.fileContent;
  const fileKey = unhex(fc.fileKeyHex);

  beforeAll(async () => {
    sodium = await loadSodium();
  });

  it('seals note blobs byte for byte', () => {
    const n = vectors.note;
    for (const field of ['meta', 'secret'] as const) {
      const v = n[field];
      expect(v.aad).toBe(noteAad(n.noteId, field));
      const blob = sealWithNonce(
        sodium,
        vaultKey,
        encodeUtf8(v.plaintext),
        v.aad,
        unhex(v.nonceHex),
      );
      expect(hex(blob)).toBe(v.blobHex);
    }
    const toB64 = (h: string): string => Buffer.from(h, 'hex').toString('base64');
    expect(openNoteMeta(sodium, vaultKey, n.noteId, toB64(n.meta.blobHex)).title).toBe(
      JSON.parse(n.meta.plaintext).title,
    );
    expect(openNoteSecret(sodium, vaultKey, n.noteId, toB64(n.secret.blobHex)).body).toBe(
      JSON.parse(n.secret.plaintext).body,
    );
  });

  it('wraps the file key and seals file meta byte for byte', () => {
    const k = vectors.fileKey;
    expect(k.aad).toBe(fileKeyAad(k.fileId));
    const wrapped = sealWithNonce(sodium, vaultKey, unhex(k.fileKeyHex), k.aad, unhex(k.nonceHex));
    expect(hex(wrapped)).toBe(k.blobHex);
    expect(wrapped.length).toBe(73);
    const b64 = Buffer.from(k.blobHex, 'hex').toString('base64');
    expect(hex(unwrapFileKey(sodium, vaultKey, k.fileId, b64))).toBe(k.fileKeyHex);

    const m = vectors.fileMeta;
    expect(m.aad).toBe(fileMetaAad(m.fileId));
    const blob = sealWithNonce(sodium, vaultKey, encodeUtf8(m.plaintext), m.aad, unhex(m.nonceHex));
    expect(hex(blob)).toBe(m.blobHex);
    const meta = openFileMeta(sodium, vaultKey, m.fileId, Buffer.from(blob).toString('base64'));
    expect(meta).toEqual(JSON.parse(m.plaintext));
  });

  it('refuses every negative blob case', () => {
    for (const c of vectors.negative.cases) {
      expect(() => open(sodium, vaultKey, unhex(c.blobHex), c.aad), c.name).toThrow(CryptoError);
    }
  });

  it('decrypts the multi-chunk and empty streams', () => {
    expect(fc.ad).toBe(fileContentAd(fc.fileId));
    expect(fc.chunkCiphertextBytes).toBe(FILE_CHUNK_CT_BYTES);
    for (const v of [fc.multiChunk, fc.empty]) {
      const ct = readBin(v.file);
      expect(sha256(ct)).toBe(v.ciphertextSha256Hex);
      expect(ct.length).toBe(fileContentLength(v.plaintextLength));
      const plain = openFileContent(sodium, fileKey, fc.fileId, ct);
      expect(plain.length).toBe(v.plaintextLength);
      expect(sha256(plain)).toBe(v.plaintextSha256Hex);
    }
  });

  it('decrypts when the stream arrives in uneven slices', () => {
    const ct = readBin(fc.multiChunk.file);
    const dec = new FileContentDecoder(sodium, fileKey, fc.fileId);
    const parts: Uint8Array[] = [];
    for (let i = 0; i < ct.length; i += 7777) parts.push(...dec.write(ct.subarray(i, i + 7777)));
    dec.end();
    expect(sha256(Buffer.concat(parts))).toBe(fc.multiChunk.plaintextSha256Hex);
  });

  it('refuses a stream without a FINAL chunk', () => {
    expect(() => openFileContent(sodium, fileKey, fc.fileId, readBin(fc.noFinal.file))).toThrow(
      CryptoError,
    );
  });

  describe('refuses tampered streams', () => {
    const base = (): Uint8Array => readBin(fc.multiChunk.file);
    const chunk = (ct: Uint8Array, i: number): Uint8Array =>
      ct.subarray(25 + i * FILE_CHUNK_CT_BYTES, 25 + (i + 1) * FILE_CHUNK_CT_BYTES);
    const cases: Record<string, () => { ct: Uint8Array; id: string }> = {
      'drop-last-chunk': () => ({
        ct: base().subarray(0, base().length - FILE_CHUNK_CT_BYTES),
        id: fc.fileId,
      }),
      'drop-last-byte': () => ({ ct: base().subarray(0, base().length - 1), id: fc.fileId }),
      'append-byte': () => ({ ct: Buffer.concat([base(), Uint8Array.of(0)]), id: fc.fileId }),
      'swap-chunks-0-1': () => {
        const b = base();
        return {
          ct: Buffer.concat([b.subarray(0, 25), chunk(b, 1), chunk(b, 0), chunk(b, 2)]),
          id: fc.fileId,
        };
      },
      'wrong-file-id': () => ({ ct: base(), id: vectors.note.noteId }),
      'version-0x02': () => {
        const b = base().slice();
        b[0] = 0x02;
        return { ct: b, id: fc.fileId };
      },
    };
    for (const name of fc.negativeTransforms) {
      it(name, () => {
        const { ct, id } = cases[name]!();
        expect(() => openFileContent(sodium, fileKey, id, ct)).toThrow(CryptoError);
      });
    }
  });

  it('round trips content of awkward sizes and has the declared length', () => {
    const key = newFileKey(sodium);
    const id = '0192f6c8-0000-4000-8000-000000000001';
    for (const len of [
      0,
      1,
      FILE_CHUNK_BYTES - 1,
      FILE_CHUNK_BYTES,
      FILE_CHUNK_BYTES + 1,
      3 * FILE_CHUNK_BYTES,
    ]) {
      const plain = rulePlain(len);
      const enc = new FileContentEncoder(sodium, key, id);
      const parts: Uint8Array[] = [];
      for (let i = 0; i < plain.length; i += 5000)
        parts.push(...enc.write(plain.subarray(i, i + 5000)));
      parts.push(...enc.end());
      const ct = Buffer.concat(parts);
      expect(ct.length).toBe(fileContentLength(len));
      expect(sha256(openFileContent(sodium, key, id, ct))).toBe(sha256(plain));
    }
    expect(sealFileContent(sodium, key, id, new Uint8Array(0)).length).toBe(fileContentLength(0));
  });

  it('seals and opens notes, file keys and meta with fresh nonces', () => {
    const id = '0192f6c8-0000-4000-8000-000000000002';
    const sealed = sealNote(sodium, vaultKey, id, { title: 't' }, { body: 'b' });
    expect(openNoteSecret(sodium, vaultKey, id, sealed.secret).body).toBe('b');
    expect(() => openNoteMeta(sodium, vaultKey, id, sealed.secret)).toThrow(CryptoError);
    const key = newFileKey(sodium);
    expect(hex(unwrapFileKey(sodium, vaultKey, id, wrapFileKey(sodium, vaultKey, id, key)))).toBe(
      hex(key),
    );
    const meta = { name: 'a.png', type: 'image/png', size: 3 };
    expect(openFileMeta(sodium, vaultKey, id, sealFileMeta(sodium, vaultKey, id, meta))).toEqual(
      meta,
    );
  });
});
