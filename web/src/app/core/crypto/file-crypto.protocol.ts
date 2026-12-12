/** Messages between FileCryptoService and file-crypto.worker.ts. */
export type WorkerRequest =
  | {
      readonly kind: 'encrypt';
      readonly file: Blob;
      readonly fileKey: Uint8Array;
      readonly fileId: string;
    }
  | { readonly kind: 'decrypt-start'; readonly fileKey: Uint8Array; readonly fileId: string }
  | { readonly kind: 'decrypt-chunk'; readonly bytes: Uint8Array }
  | { readonly kind: 'decrypt-end' }
  | { readonly kind: 'cancel' };

export type WorkerReply =
  | { readonly kind: 'progress'; readonly done: number; readonly total: number }
  | { readonly kind: 'done'; readonly blob: Blob }
  | { readonly kind: 'error'; readonly cancelled: boolean };
