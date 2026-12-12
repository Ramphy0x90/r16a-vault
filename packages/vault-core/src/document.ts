import { CryptoError, KEY_BYTES, encodeUtf8, fromBase64, open, seal, toBase64 } from './protocol';
import type { Sodium } from './sodium';

/**
 * Secure notes and encrypted files (DOCUMENTS_SPEC 3).
 *
 * Notes and file meta are sealed blobs under the vault key, exactly like credentials. File
 * content uses a fresh key per file and libsodium secretstream in fixed 64 KiB chunks, with
 * the last chunk padded so the ciphertext length reveals the size only to 64 KiB.
 */

export const noteAad = (id: string, field: 'meta' | 'secret'): string =>
  `r16a-vault:note:v1:${id.toLowerCase()}:${field}`;
export const fileKeyAad = (id: string): string => `r16a-vault:filekey:v1:${id.toLowerCase()}`;
export const fileMetaAad = (id: string): string => `r16a-vault:file:v1:${id.toLowerCase()}:meta`;
export const fileContentAd = (id: string): string =>
  `r16a-vault:file:v1:${id.toLowerCase()}:content`;

export const MAX_NOTE_TITLE = 200;
/** Fits a few RSA keys or any realistic set of recovery codes, and keeps a request under 64 KiB. */
export const MAX_NOTE_BODY_BYTES = 30_000;
export const MAX_FILE_NAME = 255;
export const MAX_FILE_DESCRIPTION = 1000;

export interface NoteMeta {
  readonly title: string;
}

export interface NoteSecret {
  readonly body: string;
}

export interface SealedNote {
  readonly meta: string;
  readonly secret: string;
}

export interface FileMeta {
  readonly name: string;
  /** As reported by the picker. A display hint only, never used to decide how to render. */
  readonly type: string;
  readonly size: number;
  readonly description?: string;
}

/**
 * Seals both note blobs. An edit passes the objects it read, unknown keys included, so keys
 * added by a newer client survive.
 */
export function sealNote(
  sodium: Sodium,
  vaultKey: Uint8Array,
  id: string,
  meta: NoteMeta,
  secret: NoteSecret,
): SealedNote {
  const metaPlain = encodeUtf8(JSON.stringify(meta));
  const secretPlain = encodeUtf8(JSON.stringify(secret));
  try {
    return {
      meta: toBase64(sodium, seal(sodium, vaultKey, metaPlain, noteAad(id, 'meta'))),
      secret: toBase64(sodium, seal(sodium, vaultKey, secretPlain, noteAad(id, 'secret'))),
    };
  } finally {
    sodium.memzero(metaPlain);
    sodium.memzero(secretPlain);
  }
}

export function openNoteMeta(
  sodium: Sodium,
  vaultKey: Uint8Array,
  id: string,
  blobB64: string,
): NoteMeta & Record<string, unknown> {
  const value = openJsonBlob(sodium, vaultKey, noteAad(id, 'meta'), blobB64);
  if (typeof value['title'] !== 'string') throw new CryptoError('decrypt-failed');
  return { ...value, title: value['title'] };
}

export function openNoteSecret(
  sodium: Sodium,
  vaultKey: Uint8Array,
  id: string,
  blobB64: string,
): NoteSecret & Record<string, unknown> {
  const value = openJsonBlob(sodium, vaultKey, noteAad(id, 'secret'), blobB64);
  if (typeof value['body'] !== 'string') throw new CryptoError('decrypt-failed');
  return { ...value, body: value['body'] };
}

/** A new random key for one file. The caller wraps it and wipes it after use. */
export function newFileKey(sodium: Sodium): Uint8Array {
  return sodium.crypto_secretstream_xchacha20poly1305_keygen();
}

export function wrapFileKey(
  sodium: Sodium,
  vaultKey: Uint8Array,
  id: string,
  fileKey: Uint8Array,
): string {
  return toBase64(sodium, seal(sodium, vaultKey, fileKey, fileKeyAad(id)));
}

export function unwrapFileKey(
  sodium: Sodium,
  vaultKey: Uint8Array,
  id: string,
  wrappedB64: string,
): Uint8Array {
  const key = open(sodium, vaultKey, fromBase64(sodium, wrappedB64), fileKeyAad(id));
  if (key.length !== KEY_BYTES) {
    sodium.memzero(key);
    throw new CryptoError('decrypt-failed');
  }
  return key;
}

export function sealFileMeta(
  sodium: Sodium,
  vaultKey: Uint8Array,
  id: string,
  meta: FileMeta,
): string {
  const plain = encodeUtf8(JSON.stringify(meta));
  try {
    return toBase64(sodium, seal(sodium, vaultKey, plain, fileMetaAad(id)));
  } finally {
    sodium.memzero(plain);
  }
}

export function openFileMeta(
  sodium: Sodium,
  vaultKey: Uint8Array,
  id: string,
  blobB64: string,
): FileMeta {
  const value = openJsonBlob(sodium, vaultKey, fileMetaAad(id), blobB64);
  const { name, type, size, description } = value;
  if (typeof name !== 'string' || typeof size !== 'number' || !Number.isSafeInteger(size)) {
    throw new CryptoError('decrypt-failed');
  }
  return {
    name,
    type: typeof type === 'string' ? type : '',
    size,
    ...(typeof description === 'string' ? { description } : {}),
  };
}

export const FILE_CONTENT_VERSION = 0x01;
export const FILE_CHUNK_BYTES = 65_536;
export const FILE_HEADER_BYTES = 24;
export const FILE_PREFIX_BYTES = 1 + FILE_HEADER_BYTES;
/** One tag byte and a 16 byte MAC per secretstream message. */
export const FILE_CHUNK_OVERHEAD = 17;
export const FILE_CHUNK_CT_BYTES = FILE_CHUNK_BYTES + FILE_CHUNK_OVERHEAD;

/** Padding always adds at least one byte, so an exact multiple of 64 KiB gets a padding-only chunk. */
export function fileChunkCount(plainLength: number): number {
  return Math.floor(plainLength / FILE_CHUNK_BYTES) + 1;
}

export function fileContentLength(plainLength: number): number {
  return FILE_PREFIX_BYTES + FILE_CHUNK_CT_BYTES * fileChunkCount(plainLength);
}

/**
 * Encrypts file content incrementally. Feed plaintext in slices of any size with `write`,
 * then call `end`. Each call returns the ciphertext bytes that became ready, the first call
 * also returning the version byte and header. The key is copied, and wiped by `end` or `abort`.
 */
export class FileContentEncoder {
  private readonly key: Uint8Array;
  private readonly ad: Uint8Array;
  private state: unknown;
  private pending = new Uint8Array(FILE_CHUNK_BYTES);
  private pendingLength = 0;
  private prefix: Uint8Array | null;
  private done = false;

  constructor(
    private readonly sodium: Sodium,
    fileKey: Uint8Array,
    fileId: string,
  ) {
    this.key = new Uint8Array(fileKey);
    this.ad = encodeUtf8(fileContentAd(fileId));
    const init = sodium.crypto_secretstream_xchacha20poly1305_init_push(this.key);
    this.state = init.state;
    this.prefix = new Uint8Array(FILE_PREFIX_BYTES);
    this.prefix[0] = FILE_CONTENT_VERSION;
    this.prefix.set(init.header, 1);
  }

  write(plain: Uint8Array): Uint8Array[] {
    this.assertOpen();
    const out = this.takePrefix();
    let offset = 0;
    while (offset < plain.length) {
      const take = Math.min(FILE_CHUNK_BYTES - this.pendingLength, plain.length - offset);
      this.pending.set(plain.subarray(offset, offset + take), this.pendingLength);
      this.pendingLength += take;
      offset += take;
      // A full block is only pushed once more data proves it is not the last one, because
      // the last block must carry the padding and the FINAL tag.
      if (this.pendingLength === FILE_CHUNK_BYTES && offset < plain.length) {
        out.push(
          this.push(this.pending, this.sodium.crypto_secretstream_xchacha20poly1305_TAG_MESSAGE),
        );
        this.pendingLength = 0;
      }
    }
    return out;
  }

  end(): Uint8Array[] {
    this.assertOpen();
    const out = this.takePrefix();
    if (this.pendingLength === FILE_CHUNK_BYTES) {
      out.push(
        this.push(this.pending, this.sodium.crypto_secretstream_xchacha20poly1305_TAG_MESSAGE),
      );
      this.pendingLength = 0;
    }
    const padded = this.sodium.pad(this.pending.subarray(0, this.pendingLength), FILE_CHUNK_BYTES);
    try {
      out.push(this.push(padded, this.sodium.crypto_secretstream_xchacha20poly1305_TAG_FINAL));
    } finally {
      this.sodium.memzero(padded);
      this.abort();
    }
    return out;
  }

  /** Wipes the key and buffered plaintext. Safe to call more than once. */
  abort(): void {
    this.done = true;
    this.sodium.memzero(this.key);
    this.sodium.memzero(this.pending);
    this.state = null;
  }

  private push(block: Uint8Array, tag: number): Uint8Array {
    return this.sodium.crypto_secretstream_xchacha20poly1305_push(
      this.state as never,
      block,
      this.ad,
      tag,
    );
  }

  private takePrefix(): Uint8Array[] {
    const p = this.prefix;
    this.prefix = null;
    return p ? [p] : [];
  }

  private assertOpen(): void {
    if (this.done) throw new CryptoError('bad-envelope');
  }
}

/**
 * Decrypts file content incrementally from slices of any size, as they arrive from the
 * network. Every rule of DOCUMENTS_SPEC 3.5 is enforced. `end` throws unless exactly one
 * FINAL chunk ended the stream, so a caller must not release plaintext before `end` returns.
 */
export class FileContentDecoder {
  private readonly key: Uint8Array;
  private readonly ad: Uint8Array;
  private state: unknown = null;
  private buffer = new Uint8Array(FILE_CHUNK_CT_BYTES);
  private buffered = 0;
  private finished = false;
  private failed = false;

  constructor(
    private readonly sodium: Sodium,
    fileKey: Uint8Array,
    fileId: string,
  ) {
    this.key = new Uint8Array(fileKey);
    this.ad = encodeUtf8(fileContentAd(fileId));
  }

  write(bytes: Uint8Array): Uint8Array[] {
    const out: Uint8Array[] = [];
    let offset = 0;
    try {
      while (offset < bytes.length) {
        if (this.finished || this.failed) this.fail();
        const want = this.state === null ? FILE_PREFIX_BYTES : FILE_CHUNK_CT_BYTES;
        const take = Math.min(want - this.buffered, bytes.length - offset);
        this.buffer.set(bytes.subarray(offset, offset + take), this.buffered);
        this.buffered += take;
        offset += take;
        if (this.buffered < want) break;
        this.buffered = 0;
        if (this.state === null) {
          this.readPrefix();
        } else {
          const plain = this.pull();
          if (plain.length > 0) out.push(plain);
        }
      }
      return out;
    } catch (e) {
      for (const chunk of out) this.sodium.memzero(chunk);
      this.abort();
      throw e instanceof CryptoError ? e : new CryptoError('decrypt-failed');
    }
  }

  end(): void {
    const complete = this.finished && this.buffered === 0 && !this.failed;
    this.abort();
    if (!complete) throw new CryptoError('decrypt-failed');
  }

  abort(): void {
    this.failed = this.failed || !this.finished;
    this.sodium.memzero(this.key);
    this.sodium.memzero(this.buffer);
    this.state = null;
  }

  private readPrefix(): void {
    if (this.buffer[0] !== FILE_CONTENT_VERSION) throw new CryptoError('bad-envelope');
    const header = this.buffer.slice(1, FILE_PREFIX_BYTES);
    this.state = this.sodium.crypto_secretstream_xchacha20poly1305_init_pull(header, this.key);
  }

  private pull(): Uint8Array {
    const s = this.sodium;
    let result: { message: Uint8Array; tag: number } | false;
    try {
      result = s.crypto_secretstream_xchacha20poly1305_pull(
        this.state as never,
        this.buffer,
        this.ad,
      );
    } catch {
      this.fail();
    }
    if (!result) this.fail();
    if (result.tag === s.crypto_secretstream_xchacha20poly1305_TAG_MESSAGE) return result.message;
    if (result.tag !== s.crypto_secretstream_xchacha20poly1305_TAG_FINAL) {
      s.memzero(result.message);
      this.fail();
    }
    this.finished = true;
    try {
      return s.unpad(result.message, FILE_CHUNK_BYTES);
    } catch {
      this.fail();
    } finally {
      s.memzero(result.message);
    }
  }

  private fail(): never {
    this.failed = true;
    throw new CryptoError('decrypt-failed');
  }
}

/** Whole-buffer helpers for tests and small inputs. Large files go through the classes above. */
export function sealFileContent(
  sodium: Sodium,
  fileKey: Uint8Array,
  fileId: string,
  plaintext: Uint8Array,
): Uint8Array {
  const enc = new FileContentEncoder(sodium, fileKey, fileId);
  return concat([...enc.write(plaintext), ...enc.end()]);
}

export function openFileContent(
  sodium: Sodium,
  fileKey: Uint8Array,
  fileId: string,
  content: Uint8Array,
): Uint8Array {
  const dec = new FileContentDecoder(sodium, fileKey, fileId);
  const parts = dec.write(content);
  try {
    dec.end();
  } catch (e) {
    for (const p of parts) sodium.memzero(p);
    throw e;
  }
  const out = concat(parts);
  for (const p of parts) sodium.memzero(p);
  return out;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let offset = 0;
  for (const p of parts) {
    out.set(p, offset);
    offset += p.length;
  }
  return out;
}

function openJsonBlob(
  sodium: Sodium,
  vaultKey: Uint8Array,
  aad: string,
  blobB64: string,
): Record<string, unknown> {
  const plain = open(sodium, vaultKey, fromBase64(sodium, blobB64), aad);
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(plain));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new CryptoError('decrypt-failed');
    }
    return parsed as Record<string, unknown>;
  } catch (e) {
    throw e instanceof CryptoError ? e : new CryptoError('decrypt-failed');
  } finally {
    sodium.memzero(plain);
  }
}
