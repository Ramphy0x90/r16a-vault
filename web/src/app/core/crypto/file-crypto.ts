/**
 * File content encryption shared by the file worker and the main thread fallback. Plaintext
 * is read in slices and ciphertext arrives in slices, so neither side is ever held whole
 * apart from the Blob the caller asked for.
 */
import {
  CryptoError,
  FILE_CHUNK_BYTES,
  FileContentDecoder,
  FileContentEncoder,
  type Sodium,
} from '@zaltys/vault-core';

/** Several chunks per read keeps the number of File reads low without holding much. */
const READ_BYTES = 16 * FILE_CHUNK_BYTES;

export type Progress = (done: number, total: number) => void;

/** Thrown when a job is cancelled, so callers can tell it from a failure. */
export class CancelledError extends Error {
  constructor() {
    super('cancelled');
    this.name = 'CancelledError';
  }
}

/** Encrypts a picked file into a ciphertext Blob. The key copy inside the encoder is wiped. */
export async function encryptFile(
  sodium: Sodium,
  file: Blob,
  fileKey: Uint8Array,
  fileId: string,
  progress: Progress,
  cancelled: () => boolean,
): Promise<Blob> {
  const enc = new FileContentEncoder(sodium, fileKey, fileId);
  const parts: Uint8Array[] = [];
  try {
    for (let offset = 0; offset < file.size; offset += READ_BYTES) {
      if (cancelled()) throw new CancelledError();
      const plain = new Uint8Array(await file.slice(offset, offset + READ_BYTES).arrayBuffer());
      parts.push(...enc.write(plain));
      sodium.memzero(plain);
      progress(Math.min(offset + READ_BYTES, file.size), file.size);
    }
    parts.push(...enc.end());
    progress(file.size, file.size);
    return new Blob(parts as BlobPart[], { type: 'application/octet-stream' });
  } finally {
    enc.abort();
  }
}

/**
 * Collects decrypted chunks. Nothing leaves before `finish`, which throws unless the stream
 * ended with exactly one FINAL chunk, so a truncated or tampered download yields nothing.
 */
export class FileDecryptJob {
  private readonly dec: FileContentDecoder;
  private readonly parts: Uint8Array[] = [];

  constructor(
    private readonly sodium: Sodium,
    fileKey: Uint8Array,
    fileId: string,
  ) {
    this.dec = new FileContentDecoder(sodium, fileKey, fileId);
  }

  write(bytes: Uint8Array): void {
    try {
      this.parts.push(...this.dec.write(bytes));
    } catch (e) {
      this.abort();
      throw e instanceof CryptoError ? e : new CryptoError('decrypt-failed');
    }
  }

  finish(): Blob {
    try {
      this.dec.end();
      // Always opaque bytes. Deciding how, or whether, to render them is the caller's job.
      return new Blob(this.parts as BlobPart[], { type: 'application/octet-stream' });
    } finally {
      this.wipeParts();
    }
  }

  abort(): void {
    this.dec.abort();
    this.wipeParts();
  }

  private wipeParts(): void {
    for (const p of this.parts) this.sodium.memzero(p);
    this.parts.length = 0;
  }
}
