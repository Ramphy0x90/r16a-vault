import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';

import { messageFor } from '../core/api/api-error';
import { ApiService } from '../core/api/api.service';
import type { CredentialDto, FolderDto } from '../core/api/api.types';
import {
  VaultCryptoService,
  type CredentialMeta,
  type CredentialSecret,
} from '../core/crypto/vault-crypto.service';
import { VaultSessionStore } from '../core/vault/vault-session.store';

export interface CredentialEntry {
  readonly id: string;
  /** Null when the row failed to decrypt, which the list shows instead of hiding it. */
  readonly meta: CredentialMeta | null;
  readonly secretBlob: string;
  /** Null when the credential is in no folder. */
  readonly folderId: string | null;
  readonly createdAt: string;
}

export interface FolderEntry {
  readonly id: string;
  /** Null when the name failed to decrypt. The folder still lists so its credentials stay reachable. */
  readonly name: string | null;
  readonly count: number;
}

/** What the list shows for one place in the vault. */
export interface VaultView {
  readonly folders: readonly FolderEntry[];
  readonly credentials: readonly CredentialEntry[];
}

export interface NewCredential {
  readonly name: string;
  readonly url: string | null;
  readonly username: string;
  readonly password: string;
  readonly mfaSecret: string | null;
  readonly folderId: string | null;
}

type LoadState = 'idle' | 'loading' | 'ready' | 'error';

/**
 * Decrypted credential list. Only meta blobs are opened here, secret blobs stay sealed
 * until a view asks for one. Everything is dropped when the vault locks.
 */
@Injectable({ providedIn: 'root' })
export class CredentialsStore {
  private readonly api = inject(ApiService);
  private readonly crypto = inject(VaultCryptoService);
  private readonly vault = inject(VaultSessionStore);

  readonly entries = signal<readonly CredentialEntry[]>([]);
  private readonly folderNames = signal<readonly { id: string; name: string | null }[]>([]);
  readonly state = signal<LoadState>('idle');
  readonly error = signal('');
  readonly query = signal('');

  /** Every folder, sorted by name, with how many credentials each holds. */
  readonly folders = computed<readonly FolderEntry[]>(() => {
    const counts = new Map<string, number>();
    for (const e of this.entries()) {
      if (e.folderId) counts.set(e.folderId, (counts.get(e.folderId) ?? 0) + 1);
    }
    return this.folderNames()
      .map((f) => ({ ...f, count: counts.get(f.id) ?? 0 }))
      .sort((a, b) => compareNames(a.name, b.name));
  });

  /**
   * The list for one folder, or for the top level when `folderId` is null. A search ignores
   * folders and looks through every credential, so nothing is hidden behind one.
   */
  view(folderId: string | null): VaultView {
    const q = this.query().trim().toLowerCase();
    const list = [...this.entries()].sort((a, b) => compareNames(a.meta?.name, b.meta?.name));
    if (q) {
      return {
        folders: [],
        credentials: list.filter((e) => {
          const m = e.meta;
          return !!m && [m.name, m.username, m.url ?? ''].some((f) => f.toLowerCase().includes(q));
        }),
      };
    }
    // A credential pointing at a folder this client does not know is shown at the top level.
    const known = new Set(this.folderNames().map((f) => f.id));
    const home = (e: CredentialEntry): string | null =>
      e.folderId && known.has(e.folderId) ? e.folderId : null;
    return {
      folders: folderId ? [] : this.folders(),
      credentials: list.filter((e) => home(e) === folderId),
    };
  }

  constructor() {
    effect(() => {
      this.vault.lockEpoch();
      untracked(() => this.reset());
    });
  }

  async load(): Promise<void> {
    this.state.set('loading');
    this.error.set('');
    // A lock during the round trip resets the store. Results from before it must not land.
    const epoch = this.vault.lockEpoch();
    try {
      const [rows, folderRows] = await Promise.all([
        this.api.listCredentials(),
        this.api.listFolders(),
      ]);
      const entries = await Promise.all(rows.map((r) => this.decryptRow(r)));
      const folders = await Promise.all(folderRows.map((f) => this.decryptFolder(f)));
      if (this.vault.lockEpoch() !== epoch) return;
      this.entries.set(entries);
      this.folderNames.set(folders);
      this.state.set('ready');
    } catch (e) {
      if (this.vault.lockEpoch() !== epoch) return;
      this.error.set(messageFor(e));
      this.state.set('error');
    }
  }

  async add(input: NewCredential): Promise<string> {
    const id = crypto.randomUUID();
    const meta: CredentialMeta = {
      name: input.name,
      url: input.url,
      username: input.username,
      hasTotp: !!input.mfaSecret,
    };
    const sealed = await this.vault.withKey((key) =>
      this.crypto.sealCredential(key, id, meta, {
        password: input.password,
        mfaSecret: input.mfaSecret,
      }),
    );
    const row = await this.api.createCredential({ id, ...sealed, folderId: input.folderId });
    this.entries.update((list) => [
      ...list,
      { id, meta, secretBlob: row.secret, folderId: row.folderId, createdAt: row.createdAt },
    ]);
    return id;
  }

  /** Files a credential in a folder, or takes it out with null. Only the link changes. */
  async move(id: string, folderId: string | null): Promise<void> {
    const row = await this.api.moveCredential(id, folderId);
    this.entries.update((list) =>
      list.map((e) => (e.id === id ? { ...e, folderId: row.folderId } : e)),
    );
  }

  async addFolder(name: string): Promise<string> {
    const id = crypto.randomUUID();
    const sealed = await this.vault.withKey((key) => this.crypto.sealFolderName(key, id, name));
    await this.api.createFolder({ id, name: sealed });
    this.folderNames.update((list) => [...list, { id, name }]);
    return id;
  }

  /** Seals the new name under the same id, so the folder keeps its credentials. */
  async renameFolder(id: string, name: string): Promise<void> {
    const sealed = await this.vault.withKey((key) => this.crypto.sealFolderName(key, id, name));
    await this.api.renameFolder(id, sealed);
    this.folderNames.update((list) => list.map((f) => (f.id === id ? { id, name } : f)));
  }

  /** The server keeps the folder's credentials and moves them to the top level, mirrored here. */
  async removeFolder(id: string): Promise<void> {
    await this.api.deleteFolder(id);
    this.folderNames.update((list) => list.filter((f) => f.id !== id));
    this.entries.update((list) =>
      list.map((e) => (e.folderId === id ? { ...e, folderId: null } : e)),
    );
  }

  async remove(id: string): Promise<void> {
    await this.api.deleteCredential(id);
    this.entries.update((list) => list.filter((e) => e.id !== id));
  }

  /** Opens the secret blob for one entry. Callers must drop the result as soon as it is hidden. */
  openSecret(id: string): Promise<CredentialSecret> {
    const entry = this.entries().find((e) => e.id === id);
    if (!entry) return Promise.reject(new Error('unknown credential'));
    return this.vault.withKey((key) => this.crypto.openSecret(key, id, entry.secretBlob));
  }

  private async decryptRow(r: CredentialDto): Promise<CredentialEntry> {
    let meta: CredentialMeta | null;
    try {
      meta = await this.vault.withKey((key) => this.crypto.openMeta(key, r.id, r.meta));
    } catch {
      meta = null;
    }
    return {
      id: r.id,
      meta,
      secretBlob: r.secret,
      folderId: r.folderId ?? null,
      createdAt: r.createdAt,
    };
  }

  private async decryptFolder(f: FolderDto): Promise<{ id: string; name: string | null }> {
    try {
      return {
        id: f.id,
        name: await this.vault.withKey((key) => this.crypto.openFolderName(key, f.id, f.name)),
      };
    } catch {
      return { id: f.id, name: null };
    }
  }

  private reset(): void {
    this.entries.set([]);
    this.folderNames.set([]);
    this.state.set('idle');
    this.error.set('');
    this.query.set('');
  }
}

function compareNames(a: string | null | undefined, b: string | null | undefined): number {
  return (a ?? '').localeCompare(b ?? '', undefined, { sensitivity: 'base' });
}
