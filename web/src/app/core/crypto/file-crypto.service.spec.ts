import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { FILE_CHUNK_CT_BYTES, fileContentLength, loadSodium } from '@zaltys/vault-core';
import { VaultSessionStore } from '../vault/vault-session.store';
import { CancelledError, FileCryptoService } from './file-crypto.service';

const stream = (bytes: Uint8Array, slice = 10_000): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += slice) controller.enqueue(bytes.slice(i, i + slice));
      controller.close();
    },
  });

describe('FileCryptoService', () => {
  let service: FileCryptoService;
  const id = '0192f6c8-0000-4000-8000-0000000000aa';

  beforeEach(() => {
    TestBed.configureTestingModule({ providers: [provideZonelessChangeDetection()] });
    service = TestBed.inject(FileCryptoService);
  });

  const key = async (): Promise<Uint8Array> => (await loadSodium()).randombytes_buf(32);

  it('round trips a multi chunk file and reports progress', async () => {
    const plain = Uint8Array.from({ length: 200_000 }, (_, i) => (i * 7) & 0xff);
    const k = await key();
    const seen: number[] = [];
    const ct = await service.encrypt(
      new Blob([plain]),
      new Uint8Array(k),
      id,
      (d) => seen.push(d),
      new AbortController().signal,
    );
    expect(ct.size).toBe(fileContentLength(plain.length));
    expect(seen.at(-1)).toBe(plain.length);
    const out = await service.decrypt(
      stream(new Uint8Array(await ct.arrayBuffer())),
      ct.size,
      new Uint8Array(k),
      id,
      () => undefined,
      new AbortController().signal,
    );
    expect(out.type).toBe('application/octet-stream');
    expect(new Uint8Array(await out.arrayBuffer())).toEqual(plain);
  });

  it('refuses a truncated download and yields nothing', async () => {
    const k = await key();
    const ct = new Uint8Array(
      await (
        await service.encrypt(
          new Blob([new Uint8Array(100_000)]),
          new Uint8Array(k),
          id,
          () => undefined,
          new AbortController().signal,
        )
      ).arrayBuffer(),
    );
    const cut = ct.slice(0, ct.length - FILE_CHUNK_CT_BYTES);
    await expect(
      service.decrypt(
        stream(cut),
        cut.length,
        new Uint8Array(k),
        id,
        () => undefined,
        new AbortController().signal,
      ),
    ).rejects.toThrow();
    await expect(
      service.decrypt(
        stream(ct),
        ct.length,
        new Uint8Array(k),
        'another-id',
        () => undefined,
        new AbortController().signal,
      ),
    ).rejects.toThrow();
  });

  it('stops when cancelled', async () => {
    const abort = new AbortController();
    abort.abort();
    await expect(
      service.encrypt(
        new Blob([new Uint8Array(10)]),
        await key(),
        id,
        () => undefined,
        abort.signal,
      ),
    ).rejects.toBeInstanceOf(CancelledError);
  });

  it('wipes the key it was given', async () => {
    const k = await key();
    await service.encrypt(
      new Blob([new Uint8Array(10)]),
      k,
      id,
      () => undefined,
      new AbortController().signal,
    );
    expect(k.every((b) => b === 0)).toBe(true);
    TestBed.inject(VaultSessionStore).setAnonymous();
  });
});
