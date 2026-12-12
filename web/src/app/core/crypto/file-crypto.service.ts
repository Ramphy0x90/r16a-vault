import { Injectable, effect, inject, untracked } from '@angular/core';

import { loadSodium } from '@zaltys/vault-core';
import { VaultSessionStore } from '../vault/vault-session.store';
import { CancelledError, FileDecryptJob, encryptFile, type Progress } from './file-crypto';
import type { WorkerReply, WorkerRequest } from './file-crypto.protocol';

export { CancelledError } from './file-crypto';

interface Job {
  readonly worker: Worker;
  readonly fail: (e: Error) => void;
}

/**
 * Runs file encryption and decryption in a dedicated worker per job. The file key passed in
 * is transferred to the worker, which leaves the caller's buffer empty. Locking the vault
 * terminates every running job, so no file key or plaintext outlives the lock.
 */
@Injectable({ providedIn: 'root' })
export class FileCryptoService {
  private readonly vault = inject(VaultSessionStore);
  private readonly jobs = new Set<Job>();

  constructor() {
    effect(() => {
      this.vault.lockEpoch();
      untracked(() => this.stopAll());
    });
  }

  /** Encrypts a picked file into its upload body. */
  async encrypt(
    file: Blob,
    fileKey: Uint8Array,
    fileId: string,
    progress: Progress,
    signal: AbortSignal,
  ): Promise<Blob> {
    const worker = this.spawn();
    if (!worker) {
      const sodium = await loadSodium();
      try {
        return await encryptFile(sodium, file, fileKey, fileId, progress, () => signal.aborted);
      } finally {
        sodium.memzero(fileKey);
      }
    }
    return this.run(worker, signal, progress, (send) =>
      send({ kind: 'encrypt', file, fileKey, fileId }, [fileKey.buffer]),
    );
  }

  /**
   * Decrypts a download as it streams in. Resolves only once the whole stream authenticated,
   * with an `application/octet-stream` Blob.
   */
  async decrypt(
    body: ReadableStream<Uint8Array>,
    total: number,
    fileKey: Uint8Array,
    fileId: string,
    progress: Progress,
    signal: AbortSignal,
  ): Promise<Blob> {
    const worker = this.spawn();
    const reader = body.getReader();
    if (!worker) {
      const sodium = await loadSodium();
      const job = new FileDecryptJob(sodium, fileKey, fileId);
      sodium.memzero(fileKey);
      try {
        let done = 0;
        for (;;) {
          if (signal.aborted) throw new CancelledError();
          const r = await reader.read();
          if (r.done) break;
          job.write(r.value);
          done += r.value.length;
          progress(done, total);
        }
        return job.finish();
      } catch (e) {
        job.abort();
        throw e;
      }
    }
    return this.run(worker, signal, progress, async (send) => {
      send({ kind: 'decrypt-start', fileKey, fileId }, [fileKey.buffer]);
      let done = 0;
      try {
        for (;;) {
          const r = await reader.read();
          if (r.done) break;
          done += r.value.length;
          send({ kind: 'decrypt-chunk', bytes: r.value }, [r.value.buffer]);
          progress(done, total);
        }
        send({ kind: 'decrypt-end' });
      } catch {
        // A network failure mid download. Ending the job makes the worker refuse the
        // incomplete stream, which is the error the caller sees.
        send({ kind: 'decrypt-end' });
      }
    });
  }

  private run(
    worker: Worker,
    signal: AbortSignal,
    progress: Progress,
    start: (send: (msg: WorkerRequest, transfer?: Transferable[]) => void) => unknown,
  ): Promise<Blob> {
    return new Promise<Blob>((resolve, reject) => {
      const job: Job = { worker, fail: (e) => finish(() => reject(e)) };
      const finish = (settle: () => void): void => {
        worker.terminate();
        this.jobs.delete(job);
        signal.removeEventListener('abort', onAbort);
        settle();
      };
      const onAbort = (): void => job.fail(new CancelledError());
      this.jobs.add(job);
      signal.addEventListener('abort', onAbort);
      worker.onmessage = ({ data }: MessageEvent<WorkerReply>) => {
        if (data.kind === 'progress') progress(data.done, data.total);
        else if (data.kind === 'done') finish(() => resolve(data.blob));
        else job.fail(data.cancelled ? new CancelledError() : new Error('file crypto failed'));
      };
      worker.onerror = () => job.fail(new Error('file worker failed'));
      if (signal.aborted) return onAbort();
      void start((msg, transfer = []) => worker.postMessage(msg, transfer));
    });
  }

  private spawn(): Worker | null {
    if (typeof Worker === 'undefined') return null;
    try {
      return new Worker(new URL('./file-crypto.worker', import.meta.url), { type: 'module' });
    } catch {
      return null;
    }
  }

  private stopAll(): void {
    for (const job of [...this.jobs]) job.fail(new CancelledError());
  }
}
