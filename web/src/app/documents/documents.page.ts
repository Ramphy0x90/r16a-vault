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

import { CredentialsStore } from '../credentials/credentials.store';
import { Icon } from '../shared/icon';
import { DocumentRow } from './document-row';
import { DocumentsStore, type DocumentFilter } from './documents.store';
import { FileDetails } from './file-details';
import { NoteDetails } from './note-details';
import { NoteDialog, type NoteEdit } from './note-dialog';
import { UploadDialog } from './upload-dialog';

const NARROW = '(max-width: 960px)';

/**
 * Notes and files in one two pane list, laid out like the vault. The selection is the `item`
 * query parameter, a random id, so the back button returns to the list on phones.
 */
@Component({
  selector: 'app-documents-page',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, DocumentRow, NoteDetails, FileDetails, NoteDialog, UploadDialog],
  host: { '(document:keydown)': 'onGlobalKey($event)', '(keydown)': 'onListKey($event)' },
  template: `
    @if (store.state() === 'ready' && !store.notes().length && !store.files().length) {
      <div class="empty-wrap">
        <div class="empty">
          <h2>No documents yet</h2>
          <p class="muted">
            Keep recovery codes, keys and important files here. Everything is encrypted on this
            device before it is saved.
          </p>
          <div class="empty-actions">
            @if (store.filesEnabled()) {
              <button type="button" class="btn btn-secondary" (click)="uploading.set(true)">
                Upload file
              </button>
            }
            <button type="button" class="btn btn-primary" (click)="newNote()">New note</button>
          </div>
        </div>
      </div>
    } @else {
      <div class="vault" [class.has-selection]="!!selected()">
        <section class="list-pane" aria-labelledby="docs-title">
          <header class="pane-head">
            <div class="title">
              <h1 id="docs-title">Documents</h1>
              @if (store.state() === 'ready') {
                <span class="count tabular">{{ store.notes().length + store.files().length }}</span>
              }
            </div>
            <div class="head-actions">
              @if (store.filesEnabled()) {
                <button
                  type="button"
                  class="btn btn-secondary btn-sm"
                  (click)="uploading.set(true)"
                >
                  Upload
                </button>
              }
              <button type="button" class="btn btn-primary btn-sm" (click)="newNote()">
                New note
              </button>
            </div>
          </header>

          <div class="search input-group">
            <app-icon class="search-icon" name="search" [size]="16" />
            <label for="docs-search" class="visually-hidden">Search documents</label>
            <input
              #search
              id="docs-search"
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

          @if (store.filesEnabled()) {
            <div class="filters" role="group" aria-label="Show">
              @for (f of filters; track f.value) {
                <button
                  type="button"
                  class="chip"
                  [attr.aria-pressed]="store.filter() === f.value"
                  (click)="store.filter.set(f.value)"
                >
                  {{ f.label }}
                </button>
              }
            </div>
          }

          @switch (store.state()) {
            @case ('loading') {
              <div class="state" role="status">
                <span class="spinner" aria-hidden="true"></span> Decrypting your documents…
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
              @if (!store.items().length) {
                <p class="state muted">
                  {{
                    store.query().trim()
                      ? 'Nothing matches "' + store.query() + '".'
                      : 'Nothing here yet.'
                  }}
                </p>
              } @else {
                <ul #list class="list" aria-label="Documents">
                  @for (e of store.items(); track e.id) {
                    <li>
                      <app-document-row
                        [entry]="e"
                        [selected]="selectedId() === e.id"
                        [attachedTo]="e.kind === 'file' ? credentialName(e.dto.credentialId) : null"
                        detailsId="document-detail"
                        (picked)="select(e.id)"
                      />
                    </li>
                  }
                </ul>
              }
            }
          }
        </section>

        <section id="document-detail" class="detail-pane" aria-label="Document details">
          @if (selected(); as e) {
            <button type="button" class="btn btn-ghost btn-sm back" (click)="select(null)">
              <app-icon name="arrow-left" [size]="16" /> All documents
            </button>
            @if (e.kind === 'note') {
              <app-note-details [entry]="e" (deleted)="select(null)" />
            } @else {
              <app-file-details [entry]="e" (deleted)="select(null)" />
            }
          } @else {
            <div class="placeholder">
              <p>Select a note or file to open it</p>
              <p class="keys"><kbd>/</kbd> search <kbd>↑</kbd><kbd>↓</kbd> move</p>
            </div>
          }
        </section>
      </div>
    }
    <app-note-dialog
      [edit]="noteEdit()"
      (closed)="noteEdit.set(null)"
      (saved)="onNoteSaved($event)"
    />
    <app-upload-dialog
      [open]="uploading()"
      (closed)="uploading.set(false)"
      (uploaded)="select($event)"
    />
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
    }
    .head-actions,
    .empty-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-shrink: 0;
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
    .filters {
      display: flex;
      gap: 6px;
      padding: 0 4px;
    }
    .chip {
      min-height: 28px;
      padding: 0 12px;
      border: 1px solid var(--color-border-subtle);
      border-radius: 999px;
      background: transparent;
      color: var(--color-text-muted);
      font: inherit;
      font-size: 13px;
      cursor: pointer;
    }
    .chip[aria-pressed='true'] {
      border-color: transparent;
      background: var(--color-accent-soft);
      color: var(--color-accent-soft-text);
      font-weight: 500;
    }
    @media (pointer: coarse) {
      .chip {
        min-height: 44px;
      }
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
    .detail-pane > :is(app-note-details, app-file-details) {
      max-width: 760px;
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
      max-width: 360px;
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
export class DocumentsPage {
  protected readonly store = inject(DocumentsStore);
  private readonly credentials = inject(CredentialsStore);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly searchInput = viewChild<ElementRef<HTMLInputElement>>('search');
  private readonly listEl = viewChild<ElementRef<HTMLUListElement>>('list');

  protected readonly filters: readonly { value: DocumentFilter; label: string }[] = [
    { value: 'all', label: 'All' },
    { value: 'notes', label: 'Notes' },
    { value: 'files', label: 'Files' },
  ];
  protected readonly selectedId = toSignal(
    this.route.queryParamMap.pipe(map((q) => q.get('item'))),
    { initialValue: null },
  );
  /** Only readable items open, like the vault. Unknown ids show the list. */
  protected readonly selected = computed(() => {
    const id = this.selectedId();
    if (!id) return null;
    return (
      [...this.store.notes(), ...this.store.files()].find((e) => e.id === id && e.meta) ?? null
    );
  });
  private readonly credentialNames = computed(
    () => new Map(this.credentials.entries().map((c) => [c.id, c.meta?.name ?? null])),
  );
  protected readonly noteEdit = signal<NoteEdit | null>(null);
  protected readonly uploading = signal(false);

  constructor() {
    if (this.store.state() !== 'ready') void this.store.load();
    // Attachment rows name their credential, which needs the decrypted credential list.
    if (this.credentials.state() === 'idle') void this.credentials.load();
  }

  protected credentialName(id: string | null): string | null {
    return id ? (this.credentialNames().get(id) ?? 'a credential') : null;
  }

  protected newNote(): void {
    this.noteEdit.set({ note: null });
  }

  protected onNoteSaved(result: unknown): void {
    if (typeof result === 'string') this.select(result);
  }

  protected select(id: string | null): void {
    const narrow = typeof matchMedia === 'function' && matchMedia(NARROW).matches;
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: { item: id },
      queryParamsHandling: 'merge',
      replaceUrl: !narrow || id === null,
    });
  }

  protected onGlobalKey(e: KeyboardEvent): void {
    const target = e.target as HTMLElement | null;
    const typing = !!target?.closest('input, textarea, select, [contenteditable="true"], dialog');
    const isSlash = e.key === '/' && !typing;
    const isCmdK = e.key.toLowerCase() === 'k' && (e.metaKey || e.ctrlKey);
    if ((isSlash || isCmdK) && !this.noteEdit() && !this.uploading()) {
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

  /** Arrow keys move through the list and open the focused item, like the vault. */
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
    if (!matchMedia(NARROW).matches) rows[Math.min(next, rows.length - 1)]?.click();
  }

  private rowButtons(): HTMLButtonElement[] {
    return Array.from(
      this.listEl()?.nativeElement.querySelectorAll<HTMLButtonElement>('.row-btn') ?? [],
    );
  }
}
