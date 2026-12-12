import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';

import { messageFor } from '../core/api/api-error';
import { ClipboardService } from '../core/clipboard/clipboard.service';
import { ToastService } from '../core/ui/toast.service';
import { VaultSessionStore } from '../core/vault/vault-session.store';
import { Dialog } from '../shared/dialog';
import { Icon } from '../shared/icon';
import { DETAIL_STYLES } from './detail.styles';
import { DocumentsStore, type NoteEntry, type OpenedNote } from './documents.store';
import { NoteDialog, type NoteEdit } from './note-dialog';

/**
 * Detail pane for one note. The body is decrypted when the note is opened and dropped when
 * another item is picked, the pane closes or the vault locks.
 */
@Component({
  selector: 'app-note-details',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Dialog, Icon, NoteDialog],
  template: `
    <header class="head">
      <div class="titles">
        <h2>{{ entry().meta?.title }}</h2>
        <span class="sub">Secure note</span>
      </div>
      <div class="head-actions">
        <button
          type="button"
          class="btn btn-secondary btn-sm"
          [disabled]="!opened()"
          (click)="startEdit()"
        >
          Edit
        </button>
        <button type="button" class="btn btn-danger-ghost btn-sm" (click)="confirming.set(true)">
          Delete
        </button>
      </div>
    </header>

    @if (loading()) {
      <p class="state" role="status">
        <span class="spinner" aria-hidden="true"></span> Decrypting…
      </p>
    } @else if (opened(); as n) {
      <div class="card body-card">
        <pre class="body" tabindex="0" aria-label="Note content">{{ n.secret.body || ' ' }}</pre>
        <div class="body-actions">
          <button
            type="button"
            class="btn btn-ghost btn-sm"
            (click)="copy(n.secret.body)"
            [disabled]="!n.secret.body"
          >
            Copy note
          </button>
        </div>
      </div>
    }
    @if (error()) {
      <p class="alert alert-error" role="alert">
        <app-icon name="alert-circle" [size]="16" /><span>{{ error() }}</span>
      </p>
    }
    <p class="footnote">Encrypted on this device. The note is decrypted only while it is open.</p>

    <app-note-dialog [edit]="edit()" (closed)="edit.set(null)" (saved)="onSaved($event)" />
    <app-dialog
      heading="Delete note?"
      [description]="'Delete ' + (entry().meta?.title ?? 'this note') + '? This cannot be undone.'"
      [width]="420"
      [open]="confirming()"
      (closed)="confirming.set(false)"
    >
      <div class="confirm-actions">
        <button type="button" class="btn btn-secondary" (click)="confirming.set(false)">
          Cancel
        </button>
        <button type="button" class="btn btn-danger" (click)="remove()" [disabled]="busy()">
          Delete note
        </button>
      </div>
    </app-dialog>
  `,
  styles: [
    DETAIL_STYLES,
    `
      .body-card {
        display: flex;
        flex-direction: column;
        margin: 0;
        padding: 0;
      }
      .body {
        margin: 0;
        padding: 16px;
        max-height: 60dvh;
        overflow: auto;
        font-family: var(--font-mono);
        font-size: 13px;
        line-height: 1.55;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
      }
      .body-actions {
        display: flex;
        justify-content: flex-end;
        padding: 4px 8px;
        border-top: 1px solid var(--color-border-subtle);
      }
      .state {
        display: flex;
        align-items: center;
        gap: 10px;
        font-size: 13px;
      }
    `,
  ],
})
export class NoteDetails {
  private readonly store = inject(DocumentsStore);
  private readonly vault = inject(VaultSessionStore);
  private readonly clipboard = inject(ClipboardService);
  private readonly toast = inject(ToastService);

  readonly entry = input.required<NoteEntry>();
  readonly deleted = output<void>();

  protected readonly opened = signal<OpenedNote | null>(null);
  protected readonly loading = signal(false);
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected readonly confirming = signal(false);
  protected readonly edit = signal<NoteEdit | null>(null);

  constructor() {
    effect(() => {
      const id = this.entry().id;
      this.vault.lockEpoch();
      untracked(() => void this.open(id));
    });
    inject(DestroyRef).onDestroy(() => this.opened.set(null));
  }

  protected startEdit(): void {
    const n = this.opened();
    if (n) this.edit.set({ note: n });
  }

  protected onSaved(result: OpenedNote | string): void {
    if (typeof result !== 'string' && result.id === this.entry().id) this.opened.set(result);
  }

  protected async copy(body: string): Promise<void> {
    await this.clipboard.copy(body, 'Note');
  }

  protected async remove(): Promise<void> {
    this.busy.set(true);
    try {
      const title = this.entry().meta?.title ?? 'The note';
      await this.store.removeNote(this.entry().id);
      this.confirming.set(false);
      this.toast.show(`${title} was deleted.`, 'success');
      this.deleted.emit();
    } catch (e) {
      this.confirming.set(false);
      this.error.set(messageFor(e));
    } finally {
      this.busy.set(false);
    }
  }

  /** A result that arrives after a lock or after another note was picked is discarded. */
  private async open(id: string): Promise<void> {
    this.opened.set(null);
    this.error.set('');
    if (this.vault.status() !== 'unlocked') return;
    const epoch = this.vault.lockEpoch();
    this.loading.set(true);
    try {
      const n = await this.store.openNote(id);
      if (id === this.entry().id && epoch === this.vault.lockEpoch()) this.opened.set(n);
    } catch (e) {
      if (id === this.entry().id) {
        const code = (e as { code?: unknown } | null)?.code;
        this.error.set(code ? 'This note could not be decrypted.' : messageFor(e));
      }
    } finally {
      this.loading.set(false);
    }
  }
}
