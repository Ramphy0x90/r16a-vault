import { provideZonelessChangeDetection } from '@angular/core';
import { TestBed } from '@angular/core/testing';

import { ApiService } from '../core/api/api.service';
import type { FileDto, NoteDto, NoteSummaryDto, StorageUsage } from '../core/api/api.types';
import { VaultCryptoService } from '../core/crypto/vault-crypto.service';
import { VaultSessionStore } from '../core/vault/vault-session.store';
import { DocumentsStore } from './documents.store';

const usage = (filesEnabled = true): StorageUsage => ({
  filesEnabled,
  bytesUsed: 0,
  bytesQuota: 1000,
  maxFileBytes: 100,
  fileCount: 0,
  maxFiles: 10,
  noteCount: 0,
  maxNotes: 10,
});

describe('DocumentsStore', () => {
  let crypto: VaultCryptoService;
  let vault: VaultSessionStore;
  let store: DocumentsStore;
  let key: Uint8Array;
  let notes: NoteDto[];
  let files: FileDto[];
  let updates: { id: string; version: number; meta: string; secret: string }[];
  let filesEnabled: boolean;

  const note = async (title: string, extra: Record<string, unknown> = {}): Promise<NoteDto> => {
    const id = globalThis.crypto.randomUUID();
    const sealed = await crypto.sealNote(key, id, { title, ...extra } as { title: string }, {
      body: `body of ${title}`,
    });
    return { id, ...sealed, version: 3, createdAt: '', updatedAt: '' };
  };

  const file = async (name: string, credentialId: string | null): Promise<FileDto> => {
    const id = globalThis.crypto.randomUUID();
    return {
      id,
      meta: await crypto.sealFileMeta(key, id, { name, type: 'application/pdf', size: 10 }),
      wrappedKey: await crypto.wrapFileKey(key, id, await crypto.newFileKey()),
      size: 65_578,
      credentialId,
      state: 'complete',
      createdAt: '',
      completedAt: '',
    };
  };

  beforeEach(async () => {
    notes = [];
    files = [];
    updates = [];
    filesEnabled = true;
    TestBed.configureTestingModule({
      providers: [
        provideZonelessChangeDetection(),
        {
          provide: ApiService,
          useValue: {
            storageUsage: () => Promise.resolve(usage(filesEnabled)),
            listNotes: () =>
              Promise.resolve(
                notes.map((n): NoteSummaryDto => ({
                  id: n.id,
                  meta: n.meta,
                  version: n.version,
                  createdAt: n.createdAt,
                  updatedAt: n.updatedAt,
                })),
              ),
            listFiles: () => Promise.resolve(files),
            getNote: (id: string) => Promise.resolve(notes.find((n) => n.id === id)),
            updateNote: (id: string, body: { meta: string; secret: string; version: number }) => {
              updates.push({ id, ...body });
              return Promise.resolve({
                ...body,
                id,
                version: body.version + 1,
                createdAt: '',
                updatedAt: '',
              });
            },
          },
        },
      ],
    });
    crypto = TestBed.inject(VaultCryptoService);
    vault = TestBed.inject(VaultSessionStore);
    store = TestBed.inject(DocumentsStore);
    key = await crypto.newVaultKey();
    vault.setUnlocked('alice', new Uint8Array(key));
    TestBed.tick();
  });

  it('lists notes and files together, sorted, searchable and filterable', async () => {
    notes = [await note('Recovery codes'), await note('alarm PIN')];
    files = [await file('Contract.pdf', 'cred-1'), await file('passport.jpg', null)];
    await store.load();
    expect(store.items().map((e) => (e.kind === 'note' ? e.meta?.title : e.meta?.name))).toEqual([
      'alarm PIN',
      'Contract.pdf',
      'passport.jpg',
      'Recovery codes',
    ]);
    store.query.set('CODES');
    expect(store.items().map((e) => e.id)).toEqual([notes[0].id]);
    store.query.set('');
    store.filter.set('files');
    expect(store.items().every((e) => e.kind === 'file')).toBe(true);
    expect(store.attachmentsOf('cred-1').map((f) => f.meta?.name)).toEqual(['Contract.pdf']);
    store.forgetAttachmentsOf('cred-1');
    expect(store.files().length).toBe(1);
  });

  it('keeps unreadable rows visible instead of failing the list', async () => {
    const good = await note('fine');
    const swapped = { ...(await note('other')), meta: good.meta };
    notes = [good, swapped];
    await store.load();
    expect(store.notes().find((n) => n.id === swapped.id)?.meta).toBeNull();
    expect(store.state()).toBe('ready');
  });

  it('does not ask for files when the server has no storage, and notes keep working', async () => {
    filesEnabled = false;
    files = [await file('x', null)];
    notes = [await note('Codes')];
    await store.load();
    expect(store.filesEnabled()).toBe(false);
    expect(store.files()).toEqual([]);
    expect(store.state()).toBe('ready');
    const opened = await store.openNote(notes[0].id);
    expect(opened.secret.body).toBe('body of Codes');
    const saved = await store.updateNote(opened, 'Codes v2', 'new body');
    expect(saved.version).toBe(4);
  });

  it('edits against the version it read and keeps keys from newer clients', async () => {
    notes = [await note('Codes', { color: 'green' })];
    await store.load();
    const opened = await store.openNote(notes[0].id);
    expect(opened.secret.body).toBe('body of Codes');
    const saved = await store.updateNote(opened, 'Codes v2', 'new body');
    expect(updates[0].version).toBe(3);
    expect(saved.version).toBe(4);
    const meta = await crypto.openNoteMeta(key, notes[0].id, updates[0].meta);
    expect(meta).toEqual({ title: 'Codes v2', color: 'green' });
    expect(store.notes()[0].meta?.title).toBe('Codes v2');
  });

  it('drops everything when the vault locks', async () => {
    notes = [await note('a')];
    await store.load();
    vault.lock();
    TestBed.tick();
    expect(store.notes()).toEqual([]);
    expect(store.usage()).toBeNull();
    expect(store.state()).toBe('idle');
  });
});
