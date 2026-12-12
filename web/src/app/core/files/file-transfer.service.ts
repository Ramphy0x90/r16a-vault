import { Injectable, inject } from '@angular/core';

import { fileContentLength } from '@zaltys/vault-core';
import { ApiError } from '../api/api-error';
import { ApiService } from '../api/api.service';
import type { FileDto } from '../api/api.types';
import { FileCryptoService } from '../crypto/file-crypto.service';
import { VaultCryptoService, type FileMeta } from '../crypto/vault-crypto.service';
import { SessionEvents } from '../session/session-events';
import { VaultSessionStore } from '../vault/vault-session.store';

export type TransferPhase = 'encrypting' | 'uploading' | 'downloading';
export type TransferProgress = (phase: TransferPhase, fraction: number) => void;

export interface UploadedFile {
  readonly dto: FileDto;
  readonly meta: FileMeta;
}

const BASE = '/api/v1';

/**
 * Zeroes a key copy that is still here. Handing a key to the file worker transfers its buffer,
 * which leaves this view detached and empty, and filling a detached view throws.
 */
function wipe(key: Uint8Array): void {
  if (key.byteLength > 0) key.fill(0);
}

/**
 * Moves file content between the browser and the server. Uploads are sealed in the file
 * worker, then sent with XMLHttpRequest because the app's fetch based HttpClient reports no
 * upload progress. Downloads stream from fetch into the worker. Only ciphertext and sealed
 * blobs leave this service, and plaintext only ever comes back as a Blob.
 */
@Injectable({ providedIn: 'root' })
export class FileTransferService {
  private readonly api = inject(ApiService);
  private readonly crypto = inject(VaultCryptoService);
  private readonly files = inject(FileCryptoService);
  private readonly vault = inject(VaultSessionStore);
  private readonly events = inject(SessionEvents);

  async upload(
    file: File,
    credentialId: string | null,
    progress: TransferProgress,
    signal: AbortSignal,
  ): Promise<UploadedFile> {
    const id = crypto.randomUUID();
    const meta: FileMeta = {
      name: file.name.slice(0, 255) || 'Untitled',
      type: file.type.slice(0, 255),
      size: file.size,
    };
    const fileKey = await this.crypto.newFileKey();
    let created = false;
    try {
      const [wrappedKey, sealedMeta] = await this.vault.withKey(async (key) => [
        await this.crypto.wrapFileKey(key, id, fileKey),
        await this.crypto.sealFileMeta(key, id, meta),
      ]);
      const body = await this.files.encrypt(
        file,
        fileKey,
        id,
        (done, total) => progress('encrypting', total ? done / total : 1),
        signal,
      );
      if (body.size !== fileContentLength(file.size)) throw new Error('unexpected ciphertext size');
      await this.api.createFile({
        id,
        meta: sealedMeta,
        wrappedKey,
        size: body.size,
        credentialId,
      });
      created = true;
      await this.put(id, body, (f) => progress('uploading', f), signal);
      const dto = await this.api.completeFile(id);
      return { dto, meta };
    } catch (e) {
      // A cancelled or failed upload releases its reservation right away instead of
      // waiting for the server's cleanup task.
      if (created) await this.api.deleteFile(id).catch(() => undefined);
      throw e;
    } finally {
      wipe(fileKey);
    }
  }

  /** Downloads and decrypts one file. The Blob is opaque bytes, typed by the caller. */
  async download(dto: FileDto, progress: TransferProgress, signal: AbortSignal): Promise<Blob> {
    const fileKey = await this.vault.withKey((key) =>
      this.crypto.unwrapFileKey(key, dto.id, dto.wrappedKey),
    );
    try {
      const res = await fetch(`${BASE}/files/${encodeURIComponent(dto.id)}/content`, {
        credentials: 'same-origin',
        cache: 'no-store',
        signal,
      });
      if (!res.ok || !res.body) throw await this.problem(res.status, () => res.json());
      return await this.files.decrypt(
        res.body,
        dto.size,
        fileKey,
        dto.id,
        (done, total) => progress('downloading', total ? done / total : 1),
        signal,
      );
    } finally {
      wipe(fileKey);
    }
  }

  private put(
    id: string,
    body: Blob,
    progress: (fraction: number) => void,
    signal: AbortSignal,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', `${BASE}/files/${encodeURIComponent(id)}/content`);
      xhr.setRequestHeader('X-R16a-Request', '1');
      xhr.setRequestHeader('Content-Type', 'application/octet-stream');
      xhr.responseType = 'json';
      xhr.upload.onprogress = (e) => progress(e.lengthComputable ? e.loaded / e.total : 0);
      xhr.onload = () => {
        if (xhr.status === 204) resolve();
        else void this.problem(xhr.status, () => Promise.resolve(xhr.response)).then(reject);
      };
      xhr.onerror = () => reject(new ApiError(0, 'network', null));
      xhr.onabort = () => reject(new DOMException('aborted', 'AbortError'));
      if (signal.aborted) return reject(new DOMException('aborted', 'AbortError'));
      signal.addEventListener('abort', () => xhr.abort(), { once: true });
      xhr.send(body);
    });
  }

  /** Turns a failed response into the same ApiError the HttpClient path produces. */
  private async problem(status: number, body: () => Promise<unknown>): Promise<ApiError> {
    let type: unknown;
    try {
      type = ((await body()) as { type?: unknown } | null)?.type;
    } catch {
      // A body that is not a problem document carries no slug.
    }
    const slug = typeof type === 'string' ? type.replace('urn:r16a:problem:', '') : 'unknown';
    if (status === 401 && slug === 'unauthenticated') this.events.expired();
    return new ApiError(status, status === 0 ? 'network' : slug, null);
  }
}
