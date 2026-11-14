import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { ApiService } from '../core/api/api.service';
import type { CredentialDto, FolderDto } from '../core/api/api.types';
import { VaultCryptoService } from '../core/crypto/vault-crypto.service';
import { VaultSessionStore } from '../core/vault/vault-session.store';
import { CredentialsStore } from './credentials.store';

describe('CredentialsStore', () => {
  let crypto: VaultCryptoService;
  let vault: VaultSessionStore;
  let store: CredentialsStore;
  let respond: (rows: CredentialDto[]) => void;
  let folders: FolderDto[];
  let key: Uint8Array;

  const folder = async (name: string): Promise<FolderDto> => {
    const id = globalThis.crypto.randomUUID();
    return { id, name: await crypto.sealFolderName(key, id, name), createdAt: '', updatedAt: '' };
  };

  const row = async (name: string, folderId: string | null = null): Promise<CredentialDto> => {
    const id = globalThis.crypto.randomUUID();
    const sealed = await crypto.sealCredential(
      key,
      id,
      { name, url: null, username: 'u' },
      { password: 'p', mfaSecret: null },
    );
    return { id, ...sealed, folderId, createdAt: '', updatedAt: '' };
  };

  beforeEach(async () => {
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: ApiService,
          useValue: {
            listCredentials: () => new Promise<CredentialDto[]>((resolve) => (respond = resolve)),
            listFolders: () => Promise.resolve(folders),
            deleteFolder: () => Promise.resolve(null),
          },
        },
      ],
    });
    folders = [];
    crypto = TestBed.inject(VaultCryptoService);
    vault = TestBed.inject(VaultSessionStore);
    store = TestBed.inject(CredentialsStore);
    key = await crypto.newVaultKey();
    vault.setUnlocked('alice', new Uint8Array(key));
    TestBed.tick();
  });

  it('decrypts the list and drops everything on lock', async () => {
    const loading = store.load();
    respond([await row('Mail')]);
    await loading;
    expect(store.entries()[0].meta?.name).toBe('Mail');
    vault.lock();
    TestBed.tick();
    expect(store.entries()).toEqual([]);
    expect(store.state()).toBe('idle');
  });

  it('discards a response that arrives after the vault locked', async () => {
    const loading = store.load();
    const rows = [await row('Mail')];
    vault.lock();
    TestBed.tick();
    respond(rows);
    await loading;
    expect(store.entries()).toEqual([]);
    expect(store.state()).toBe('idle');
  });

  it('groups credentials by folder and searches across all of them', async () => {
    const work = await folder('Work');
    const broken = { ...(await folder('Home')), name: (await folder('x')).name };
    folders = [work, broken];
    const loading = store.load();
    respond([
      await row('Mail', work.id),
      await row('Bank'),
      await row('Lost', globalThis.crypto.randomUUID()),
    ]);
    await loading;

    expect(store.folders().map((f) => [f.name, f.count])).toEqual([
      [null, 0],
      ['Work', 1],
    ]);
    const top = store.view(null);
    expect(top.folders).toHaveLength(2);
    // A credential whose folder is unknown stays reachable at the top level.
    expect(top.credentials.map((e) => e.meta?.name)).toEqual(['Bank', 'Lost']);
    expect(store.view(work.id).credentials.map((e) => e.meta?.name)).toEqual(['Mail']);

    store.query.set('mail');
    expect(store.view(null)).toEqual({ folders: [], credentials: [store.entries()[0]] });
  });

  it('moves the credentials of a deleted folder to the top level', async () => {
    const work = await folder('Work');
    folders = [work];
    const loading = store.load();
    respond([await row('Mail', work.id)]);
    await loading;

    await store.removeFolder(work.id);
    expect(store.folders()).toEqual([]);
    expect(store.view(null).credentials.map((e) => e.folderId)).toEqual([null]);
  });
});
