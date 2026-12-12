import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, Router } from '@angular/router';
import { map } from 'rxjs';

import { messageFor } from '../core/api/api-error';
import { ToastService } from '../core/ui/toast.service';
import { DocumentsStore } from '../documents/documents.store';
import { GeneratedHandoff } from '../generator/generated-handoff';
import { Dialog } from '../shared/dialog';
import { Icon } from '../shared/icon';
import { AddCredentialDialog } from './add-credential.dialog';
import { CredentialDetails } from './credential-details';
import { CredentialRow } from './credential-row';
import { CredentialsStore } from './credentials.store';
import { FolderDialog, type FolderEdit } from './folder-dialog';
import { FolderRow } from './folder-row';

const NARROW = '(max-width: 960px)';

/**
 * Two pane vault. The list stays put while the detail pane follows the selection, which is
 * kept in the `item` query parameter so the browser back button behaves on phones, where the
 * detail replaces the list. The open folder is the `folder` parameter for the same reason.
 * Only random ids go in the URL, never content.
 */
@Component({
  selector: 'app-credentials-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    Icon,
    Dialog,
    CredentialRow,
    CredentialDetails,
    AddCredentialDialog,
    FolderRow,
    FolderDialog,
  ],
  host: { '(document:keydown)': 'onGlobalKey($event)', '(keydown)': 'onListKey($event)' },
  template: `
    @if (store.state() === 'ready' && !store.entries().length && !store.folders().length) {
      <div class="empty-wrap">
        <div class="empty">
          <h2>Your vault is empty</h2>
          <p class="muted">
            Add your first login. It is encrypted on this device before it is saved.
          </p>
          <div class="empty-actions">
            <button type="button" class="btn btn-secondary" (click)="openNewFolder()">
              Add folder
            </button>
            <button type="button" class="btn btn-primary" (click)="openAdd()">
              Add credential
            </button>
          </div>
        </div>
      </div>
    } @else {
      <div class="vault" [class.has-selection]="!!selectedEntry()">
        <section class="list-pane" aria-labelledby="vault-title">
          @if (folder()) {
            <button type="button" class="btn btn-ghost btn-sm up" (click)="openFolder(null)">
              <app-icon name="arrow-left" [size]="16" /> Vault
            </button>
          }
          <header class="pane-head">
            <div class="title">
              <h1 id="vault-title">
                {{ folder() ? (folder()?.name ?? 'Unreadable folder') : 'Vault' }}
              </h1>
              @if (store.state() === 'ready') {
                <span class="count tabular">{{ folder()?.count ?? store.entries().length }}</span>
              }
            </div>
            <div class="head-actions">
              @if (folder(); as f) {
                <button
                  type="button"
                  class="icon-btn"
                  aria-label="Rename folder"
                  title="Rename folder"
                  (click)="folderEdit.set({ id: f.id, name: f.name ?? '' })"
                >
                  <app-icon name="pencil" [size]="16" />
                </button>
                <button
                  type="button"
                  class="icon-btn"
                  aria-label="Delete folder"
                  title="Delete folder"
                  (click)="deletingFolder.set(true)"
                >
                  <app-icon name="trash" [size]="16" />
                </button>
              } @else {
                <button type="button" class="btn btn-secondary btn-sm" (click)="openNewFolder()">
                  Add folder
                </button>
              }
              <button type="button" class="btn btn-primary btn-sm" (click)="openAdd()">
                Add credential
              </button>
            </div>
          </header>

          <div class="search input-group">
            <app-icon class="search-icon" name="search" [size]="16" />
            <label for="vault-search" class="visually-hidden">Search credentials</label>
            <input
              #search
              id="vault-search"
              class="input"
              type="search"
              placeholder="Search"
              [value]="store.query()"
              (input)="store.query.set($any($event.target).value)"
              (keydown.arrowdown)="focusRow(0, $event)"
              autocomplete="off"
            />
            <kbd aria-hidden="true">/</kbd>
          </div>

          @switch (store.state()) {
            @case ('loading') {
              <div class="state" role="status">
                <span class="spinner" aria-hidden="true"></span> Decrypting your vault…
              </div>
            }
            @case ('error') {
              <div class="state" role="alert">
                <p>{{ store.error() }}</p>
                <button type="button" class="btn btn-secondary btn-sm" (click)="store.load()">
                  Try again
                </button>
              </div>
            }
            @case ('ready') {
              @if (store.query().trim() && !view().credentials.length) {
                <p class="state muted">No credentials match "{{ store.query() }}".</p>
              } @else if (!view().folders.length && !view().credentials.length) {
                <p class="state muted">
                  This folder is empty. Add a credential here, or move one in from its details.
                </p>
              } @else {
                <ul #list class="list" [attr.aria-label]="folder() ? 'Folder contents' : 'Vault'">
                  @for (f of view().folders; track f.id) {
                    <li><app-folder-row [folder]="f" (opened)="openFolder(f.id)" /></li>
                  }
                  @for (e of view().credentials; track e.id) {
                    <li>
                      <app-credential-row
                        [entry]="e"
                        [selected]="selectedId() === e.id"
                        detailsId="credential-detail"
                        (picked)="select(e.id)"
                      />
                    </li>
                  }
                </ul>
              }
            }
          }
        </section>

        <section id="credential-detail" class="detail-pane" aria-label="Credential details">
          @if (selectedEntry(); as e) {
            <button type="button" class="btn btn-ghost btn-sm back" (click)="select(null)">
              <app-icon name="arrow-left" [size]="16" /> All credentials
            </button>
            @if (e.meta; as meta) {
              <app-credential-details
                [credentialId]="e.id"
                [meta]="meta"
                [folderId]="e.folderId"
                (deleted)="select(null)"
              />
            }
          } @else {
            <div class="placeholder">
              <p>Select a credential to see its details</p>
              <p class="keys"><kbd>/</kbd> search <kbd>↑</kbd><kbd>↓</kbd> move</p>
            </div>
          }
        </section>
      </div>
    }
    <app-add-credential-dialog
      [open]="adding()"
      [initialPassword]="prefill()"
      [folderId]="folder()?.id ?? null"
      (closed)="closeAdd()"
      (created)="select($event)"
    />
    <app-folder-dialog
      [edit]="folderEdit()"
      (closed)="folderEdit.set(null)"
      (created)="openFolder($event)"
    />
    @if (folder(); as f) {
      <app-dialog
        heading="Delete folder?"
        [description]="deleteFolderText()"
        [width]="420"
        [open]="deletingFolder()"
        (closed)="deletingFolder.set(false)"
      >
        @if (folderError()) {
          <p class="alert alert-error" role="alert">
            <app-icon name="alert-circle" [size]="16" /><span>{{ folderError() }}</span>
          </p>
        }
        <div class="confirm-actions">
          <button type="button" class="btn btn-secondary" (click)="deletingFolder.set(false)">
            Cancel
          </button>
          <button
            type="button"
            class="btn btn-danger"
            (click)="removeFolder(f.id)"
            [disabled]="folderBusy()"
          >
            Delete folder
          </button>
        </div>
      </app-dialog>
    }
  `,
  styles: `
    :host {
      display: block;
    }
    .vault {
      display: grid;
      grid-template-columns: minmax(300px, 380px) minmax(0, 1fr);
      min-height: 100dvh;
    }
    .list-pane {
      display: flex;
      flex-direction: column;
      gap: 12px;
      min-width: 0;
      padding: 20px 12px 20px 16px;
      border-right: 1px solid var(--color-border-subtle);
    }
    .pane-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      padding: 0 4px;
    }
    .title {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }
    h1 {
      font-size: 1.125rem;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .head-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
    }
    .up {
      align-self: flex-start;
      margin: -6px 0 -4px -4px;
    }
    .confirm-actions {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
    }
    .empty-actions {
      display: flex;
      gap: 8px;
    }
    .count {
      padding: 1px 7px;
      border-radius: 999px;
      background: var(--color-surface-3);
      color: var(--color-text-muted);
      font-size: 12px;
      font-weight: 500;
    }
    .search {
      padding-left: 10px;
    }
    .search-icon {
      color: var(--color-text-muted);
    }
    .search .input {
      padding-left: 6px;
    }
    .search kbd {
      margin-right: 4px;
    }
    .list {
      display: flex;
      flex-direction: column;
      gap: 1px;
      margin: 0;
      padding: 0;
      list-style: none;
    }
    .state {
      display: flex;
      align-items: center;
      gap: 10px;
      flex-wrap: wrap;
      padding: 12px 6px;
      font-size: 13px;
    }
    .detail-pane {
      min-width: 0;
      padding: 28px 32px 48px;
    }
    .detail-pane app-credential-details {
      max-width: 680px;
    }
    .back {
      display: none;
      margin: -6px 0 12px -8px;
    }
    .placeholder {
      display: flex;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 8px;
      height: 100%;
      min-height: 320px;
      color: var(--color-text-muted);
      text-align: center;
    }
    .keys {
      display: flex;
      align-items: center;
      gap: 4px;
      font-size: 12px;
    }
    .keys kbd + kbd {
      margin-left: -1px;
    }
    .empty-wrap {
      display: grid;
      place-items: center;
      min-height: 100dvh;
      padding: 24px;
    }
    .empty {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 10px;
      max-width: 340px;
      text-align: center;
    }
    .empty p {
      margin-bottom: 10px;
    }
    @media (max-width: 960px) {
      .vault {
        grid-template-columns: minmax(0, 1fr);
        min-height: auto;
      }
      .list-pane {
        border-right: 0;
        padding: 16px 12px;
      }
      .detail-pane {
        display: none;
        padding: 16px 16px 40px;
      }
      .has-selection .list-pane {
        display: none;
      }
      .has-selection .detail-pane {
        display: block;
      }
      .back {
        display: inline-flex;
      }
      .empty-wrap {
        min-height: 70dvh;
      }
    }
  `,
})
export class CredentialsPage {
  protected readonly store = inject(CredentialsStore);
  private readonly handoff = inject(GeneratedHandoff);
  private readonly toast = inject(ToastService);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly searchInput = viewChild<ElementRef<HTMLInputElement>>('search');
  private readonly listEl = viewChild<ElementRef<HTMLUListElement>>('list');

  protected readonly selectedId = toSignal(
    this.route.queryParamMap.pipe(map((q) => q.get('item'))),
    {
      initialValue: null,
    },
  );
  protected readonly selectedEntry = computed(() => {
    const id = this.selectedId();
    return id ? (this.store.entries().find((e) => e.id === id && e.meta) ?? null) : null;
  });
  private readonly folderParam = toSignal(
    this.route.queryParamMap.pipe(map((q) => q.get('folder'))),
    { initialValue: null },
  );
  /** The open folder. An id that is unknown, for instance after a delete, shows the top level. */
  protected readonly folder = computed(() => {
    const id = this.folderParam();
    return id ? (this.store.folders().find((f) => f.id === id) ?? null) : null;
  });
  protected readonly view = computed(() => this.store.view(this.folder()?.id ?? null));
  protected readonly folderEdit = signal<FolderEdit | null>(null);
  protected readonly deletingFolder = signal(false);
  protected readonly folderBusy = signal(false);
  protected readonly folderError = signal('');
  protected readonly deleteFolderText = computed(() => {
    const f = this.folder();
    if (!f) return '';
    const name = f.name ?? 'this folder';
    if (!f.count) return `Delete ${name}? It is empty.`;
    const what = f.count === 1 ? 'Its credential moves' : `Its ${f.count} credentials move`;
    return `Delete ${name}? ${what} back to the main list, nothing else is deleted.`;
  });
  protected readonly adding = signal(false);
  protected readonly prefill = signal<string | null>(null);

  constructor() {
    if (this.store.state() !== 'ready') void this.store.load();
    // Attachments show on the credential detail. A failure here only hides them.
    void inject(DocumentsStore).ensureLoaded();
    if (this.route.snapshot.queryParamMap.has('new')) {
      this.prefill.set(this.handoff.take());
      this.adding.set(true);
    }
  }

  protected select(id: string | null): void {
    // On wide screens each pick replaces the history entry, on phones it pushes one so back returns to the list.
    const narrow = typeof matchMedia === 'function' && matchMedia(NARROW).matches;
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { item: id, new: null },
      queryParamsHandling: 'merge',
      replaceUrl: !narrow || id === null,
    });
  }

  /** Pushes a history entry, so the back button leaves the folder. */
  protected openFolder(id: string | null): void {
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { folder: id, new: null },
      queryParamsHandling: 'merge',
    });
  }

  protected openNewFolder(): void {
    this.folderEdit.set({ id: null, name: '' });
  }

  protected async removeFolder(id: string): Promise<void> {
    this.folderBusy.set(true);
    this.folderError.set('');
    try {
      const name = this.folder()?.name ?? 'The folder';
      await this.store.removeFolder(id);
      this.deletingFolder.set(false);
      this.toast.show(`${name} was deleted.`, 'success');
      this.openFolder(null);
    } catch (e) {
      this.folderError.set(messageFor(e));
    } finally {
      this.folderBusy.set(false);
    }
  }

  protected openAdd(): void {
    this.prefill.set(null);
    this.adding.set(true);
  }

  protected closeAdd(): void {
    this.adding.set(false);
    this.prefill.set(null);
  }

  /** Slash or the platform search shortcut jumps to search from anywhere on the page. */
  protected onGlobalKey(e: KeyboardEvent): void {
    const target = e.target as HTMLElement | null;
    const typing = !!target?.closest('input, textarea, select, [contenteditable="true"], dialog');
    const isSlash = e.key === '/' && !typing;
    const isCmdK = e.key.toLowerCase() === 'k' && (e.metaKey || e.ctrlKey);
    if ((isSlash || isCmdK) && !this.adding()) {
      e.preventDefault();
      this.searchInput()?.nativeElement.focus();
      this.searchInput()?.nativeElement.select();
    }
  }

  protected focusRow(index: number, e: Event): void {
    const rows = this.rowButtons();
    if (!rows.length) return;
    e.preventDefault();
    rows[Math.max(0, Math.min(index, rows.length - 1))].focus();
  }

  /** Arrow keys move through the list and open the focused item, like a mail client. */
  protected onListKey(e: KeyboardEvent): void {
    if (!(e.target as HTMLElement | null)?.classList.contains('row-btn')) return;
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
    const rows = this.rowButtons();
    const current = rows.indexOf(document.activeElement as HTMLButtonElement);
    const next =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? rows.length - 1
          : current + (e.key === 'ArrowDown' ? 1 : -1);
    if (next < 0) {
      e.preventDefault();
      this.searchInput()?.nativeElement.focus();
      return;
    }
    this.focusRow(next, e);
    // Folders open only on Enter or click, otherwise arrowing past one would jump into it.
    const row = rows[Math.min(next, rows.length - 1)];
    if (!matchMedia(NARROW).matches && !row?.classList.contains('folder-btn')) row?.click();
  }

  private rowButtons(): HTMLButtonElement[] {
    return Array.from(
      this.listEl()?.nativeElement.querySelectorAll<HTMLButtonElement>('.row-btn') ?? [],
    );
  }
}
