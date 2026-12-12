import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import type { FileDto } from '../api/api.types';
import { FileCryptoService } from '../crypto/file-crypto.service';
import { VaultCryptoService } from '../crypto/vault-crypto.service';
import { VaultSessionStore } from '../vault/vault-session.store';
import { FileTransferService } from './file-transfer.service';

describe('FileTransferService', () => {
  afterEach(() => vi.restoreAllMocks());

  it('survives the file key being transferred to the worker', async () => {
    let seenKey: Uint8Array | null = null;
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: FileCryptoService,
          useValue: {
            // Transferring detaches the caller's buffer, exactly as postMessage does.
            decrypt: (_b: unknown, _t: number, key: Uint8Array) => {
              seenKey = key;
              structuredClone(key.buffer, { transfer: [key.buffer] });
              return Promise.resolve(new Blob(['plain']));
            },
          },
        },
      ],
    });
    const crypto = TestBed.inject(VaultCryptoService);
    const vault = TestBed.inject(VaultSessionStore);
    const vaultKey = await crypto.newVaultKey();
    vault.setUnlocked('alice', new Uint8Array(vaultKey));
    const id = globalThis.crypto.randomUUID();
    const dto: FileDto = {
      id,
      meta: await crypto.sealFileMeta(vaultKey, id, { name: 'a', type: '', size: 5 }),
      wrappedKey: await crypto.wrapFileKey(vaultKey, id, await crypto.newFileKey()),
      size: 65_578,
      credentialId: null,
      state: 'complete',
      createdAt: '',
      completedAt: '',
    };
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new Uint8Array(10)));
    const blob = await TestBed.inject(FileTransferService).download(
      dto,
      () => undefined,
      new AbortController().signal,
    );
    expect(await blob.text()).toBe('plain');
    expect(seenKey!.byteLength).toBe(0);
  });
});
