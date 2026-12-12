import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';

import { messageFor } from '../core/api/api-error';
import { ApiService } from '../core/api/api.service';
import type { FileDto, NoteSummaryDto, StorageUsage } from '../core/api/api.types';
import {
  VaultCryptoService,
  type FileMeta,
  type NoteMeta,
  type NoteSecret,
} from '../core/crypto/vault-crypto.service';
import { FileTransferService, type TransferProgress } from '../core/files/file-transfer.service';
import { VaultSessionStore } from '../core/vault/vault-session.store';

export interface NoteEntry {
  readonly kind: 'note';
  readonly id: string;
  /** Null when the title failed to decrypt. The row still lists so it can be deleted. */
  readonly meta: NoteMeta | null;
  readonly version: number;
  readonly updatedAt: string;
}

export interface FileEntry {
  readonly kind: 'file';
  readonly id: string;
  /** Null when the meta failed to decrypt. */
  readonly meta: FileMeta | null;
  readonly dto: FileDto;
}

export type DocumentEntry = NoteEntry | FileEntry;

/** A note opened for reading or editing, with the version an edit must match. */
export interface OpenedNote {
  readonly id: string;
  readonly meta: NoteMeta;
  readonly secret: NoteSecret;
  readonly version: number;
}

export type DocumentFilter = 'all' | 'notes' | 'files';

type LoadState = 'idle' | 'loading' | 'ready' | 'error';

/**
 * Decrypted notes and files for the Documents section and the credential attachments. Only
 * titles and file meta are opened here. Note bodies are opened per note on demand and file
 * content goes through the transfer service. Everything is dropped when the vault locks.
 */
@Injectable({ providedIn: 'root' })
export class DocumentsStore {
  private readonly api = inject(ApiService);
  private readonly crypto = inject(VaultCryptoService);
  private readonly transfer = inject(FileTransferService);
  private readonly vault = inject(VaultSessionStore);

  readonly notes = signal<readonly NoteEntry[]>([]);
  readonly files = signal<readonly FileEntry[]>([]);
  readonly usage = signal<StorageUsage | null>(null);
  readonly state = signal<LoadState>('idle');
  readonly error = signal('');
  readonly query = signal('');
  readonly filter = signal<DocumentFilter>('all');
  readonly filesEnabled = computed(() => this.usage()?.filesEnabled ?? false);

  /** Notes and files in one list, sorted by title or name, narrowed by search and filter. */
  readonly items = computed<readonly DocumentEntry[]>(() => {
    const q = this.query().trim().toLowerCase();
    const f = this.filter();
    const all: DocumentEntry[] = [
      ...(f === 'files' ? [] : this.notes()),
      ...(f === 'notes' ? [] : this.files()),
    ];
    return all
      .filter((e) => !q || (titleOf(e) ?? '').toLowerCase().includes(q))
      .sort((a, b) =>
        (titleOf(a) ?? '').localeCompare(titleOf(b) ?? '', undefined, { sensitivity: 'base' }),
      );
  });

  constructor() {
    effect(() => {
      this.vault.lockEpoch();
      untracked(() => this.reset());
    });
  }

  /** Attachments of one credential, oldest first. */
  attachmentsOf(credentialId: string): readonly FileEntry[] {
    return this.files().filter((f) => f.dto.credentialId === credentialId);
  }

  async load(): Promise<void> {
    this.state.set('loading');
    this.error.set('');
    // A lock during the round trip resets the store. Results from before it must not land.
    const epoch = this.vault.lockEpoch();
    try {
      const usage = await this.api.storageUsage();
      const [noteRows, fileRows] = await Promise.all([
        this.api.listNotes(),
        usage.filesEnabled ? this.api.listFiles() : Promise.resolve([]),
      ]);
      const notes = await Promise.all(noteRows.map((n) => this.decryptNote(n)));
      const files = await Promise.all(fileRows.map((f) => this.decryptFile(f)));
      if (this.vault.lockEpoch() !== epoch) return;
      this.usage.set(usage);
      this.notes.set(notes);
      this.files.set(files);
      this.state.set('ready');
    } catch (e) {
      if (this.vault.lockEpoch() !== epoch) return;
      this.error.set(messageFor(e));
      this.state.set('error');
    }
  }

  async ensureLoaded(): Promise<void> {
    if (this.state() === 'idle' || this.state() === 'error') await this.load();
  }

  async refreshUsage(): Promise<void> {
    const epoch = this.vault.lockEpoch();
    const usage = await this.api.storageUsage();
    if (this.vault.lockEpoch() === epoch) this.usage.set(usage);
  }

  async addNote(meta: NoteMeta, secret: NoteSecret): Promise<string> {
    const id = crypto.randomUUID();
    const sealed = await this.vault.withKey((key) => this.crypto.sealNote(key, id, meta, secret));
    const row = await this.api.createNote({ id, ...sealed });
    this.notes.update((list) => [
      ...list,
      { kind: 'note', id, meta, version: row.version, updatedAt: row.updatedAt },
    ]);
    void this.refreshUsage();
    return id;
  }

  /** Opens one note's body. Callers drop the result when the note is closed. */
  async openNote(id: string): Promise<OpenedNote> {
    const row = await this.api.getNote(id);
    return this.vault.withKey(async (key) => ({
      id,
      meta: await this.crypto.openNoteMeta(key, id, row.meta),
      secret: await this.crypto.openNoteSecret(key, id, row.secret),
      version: row.version,
    }));
  }

  /**
   * Saves an edit against the version that was read. Keys a newer client added to the blobs
   * are carried over from `opened`, so this client never drops them.
   */
  async updateNote(opened: OpenedNote, title: string, body: string): Promise<OpenedNote> {
    const meta = { ...opened.meta, title };
    const secret = { ...opened.secret, body };
    const sealed = await this.vault.withKey((key) =>
      this.crypto.sealNote(key, opened.id, meta, secret),
    );
    const row = await this.api.updateNote(opened.id, { ...sealed, version: opened.version });
    this.notes.update((list) =>
      list.map((n) =>
        n.id === opened.id ? { ...n, meta, version: row.version, updatedAt: row.updatedAt } : n,
      ),
    );
    return { id: opened.id, meta, secret, version: row.version };
  }

  async removeNote(id: string): Promise<void> {
    await this.api.deleteNote(id);
    this.notes.update((list) => list.filter((n) => n.id !== id));
    void this.refreshUsage();
  }

  async upload(
    file: File,
    credentialId: string | null,
    progress: TransferProgress,
    signal: AbortSignal,
  ): Promise<FileEntry> {
    const epoch = this.vault.lockEpoch();
    try {
      const { dto, meta } = await this.transfer.upload(file, credentialId, progress, signal);
      const entry: FileEntry = { kind: 'file', id: dto.id, meta, dto };
      if (this.vault.lockEpoch() === epoch) this.files.update((list) => [...list, entry]);
      return entry;
    } finally {
      void this.refreshUsage().catch(() => undefined);
    }
  }

  download(entry: FileEntry, progress: TransferProgress, signal: AbortSignal): Promise<Blob> {
    return this.transfer.download(entry.dto, progress, signal);
  }

  /** Attaches a file to a credential, or makes it standalone with null. Only the link changes. */
  async attach(id: string, credentialId: string | null): Promise<void> {
    const dto = await this.api.attachFile(id, credentialId);
    this.files.update((list) => list.map((f) => (f.id === id ? { ...f, dto } : f)));
  }

  async removeFile(id: string): Promise<void> {
    await this.api.deleteFile(id);
    this.files.update((list) => list.filter((f) => f.id !== id));
    void this.refreshUsage();
  }

  /** Mirrors the server, which deletes a credential's attachments with it. */
  forgetAttachmentsOf(credentialId: string): void {
    this.files.update((list) => list.filter((f) => f.dto.credentialId !== credentialId));
    if (this.state() === 'ready') void this.refreshUsage().catch(() => undefined);
  }

  private async decryptNote(n: NoteSummaryDto): Promise<NoteEntry> {
    let meta: NoteMeta | null;
    try {
      meta = await this.vault.withKey((key) => this.crypto.openNoteMeta(key, n.id, n.meta));
    } catch {
      meta = null;
    }
    return { kind: 'note', id: n.id, meta, version: n.version, updatedAt: n.updatedAt };
  }

  private async decryptFile(f: FileDto): Promise<FileEntry> {
    let meta: FileMeta | null;
    try {
      meta = await this.vault.withKey((key) => this.crypto.openFileMeta(key, f.id, f.meta));
    } catch {
      meta = null;
    }
    return { kind: 'file', id: f.id, meta, dto: f };
  }

  private reset(): void {
    this.notes.set([]);
    this.files.set([]);
    this.usage.set(null);
    this.state.set('idle');
    this.error.set('');
    this.query.set('');
    this.filter.set('all');
  }
}

export function titleOf(e: DocumentEntry): string | null {
  return e.kind === 'note' ? (e.meta?.title ?? null) : (e.meta?.name ?? null);
}
