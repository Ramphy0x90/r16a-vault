/// <reference lib="webworker" />
/**
 * Encrypts and decrypts file content off the main thread. One worker runs one job and is
 * terminated afterwards, so its key copy and buffers die with it. The vault key never comes
 * here, only the single file key the job needs.
 */
import { loadSodium } from '@zaltys/vault-core';

import { CancelledError, FileDecryptJob, encryptFile } from './file-crypto';
import type { WorkerRequest, WorkerReply } from './file-crypto.protocol';

let decrypting: FileDecryptJob | null = null;
let cancelled = false;

const reply = (msg: WorkerReply, transfer: Transferable[] = []): void => postMessage(msg, transfer);

addEventListener('message', async ({ data }: MessageEvent<WorkerRequest>) => {
  const sodium = await loadSodium();
  try {
    switch (data.kind) {
      case 'encrypt': {
        const blob = await encryptFile(
          sodium,
          data.file,
          data.fileKey,
          data.fileId,
          (done, total) => reply({ kind: 'progress', done, total }),
          () => cancelled,
        );
        reply({ kind: 'done', blob });
        break;
      }
      case 'decrypt-start':
        decrypting = new FileDecryptJob(sodium, data.fileKey, data.fileId);
        break;
      case 'decrypt-chunk':
        decrypting?.write(data.bytes);
        break;
      case 'decrypt-end': {
        const job = decrypting;
        decrypting = null;
        if (!job) throw new Error('no job');
        reply({ kind: 'done', blob: job.finish() });
        break;
      }
      case 'cancel':
        cancelled = true;
        decrypting?.abort();
        decrypting = null;
        break;
    }
  } catch (e) {
    decrypting?.abort();
    decrypting = null;
    reply({ kind: 'error', cancelled: e instanceof CancelledError });
  } finally {
    if ('fileKey' in data) sodium.memzero(data.fileKey);
  }
});
