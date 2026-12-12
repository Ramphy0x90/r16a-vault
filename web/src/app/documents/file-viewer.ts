import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
  signal,
  untracked,
} from '@angular/core';

import { messageFor } from '../core/api/api-error';
import { CancelledError } from '../core/crypto/file-crypto.service';
import type { TransferPhase } from '../core/files/file-transfer.service';
import { formatBytes, saveBlob, sniffPreview, type PreviewKind } from '../core/files/preview';
import { VaultSessionStore } from '../core/vault/vault-session.store';
import { Icon } from '../shared/icon';
import { DocumentsStore, type FileEntry } from './documents.store';
import { FilePreview } from './file-preview';

/**
 * Downloads, decrypts, previews and saves one file. The decrypted Blob is kept only while
 * this view shows the same file, so preview and save share one download, and it is dropped
 * when the file changes, the view closes or the vault locks.
 */
@Component({
  selector: 'app-file-viewer',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon, FilePreview],
  template: `
    <div class="actions">
      <button
        type="button"
        class="btn btn-secondary btn-sm"
        (click)="preview()"
        [disabled]="busy()"
      >
        Preview
      </button>
      <button type="button" class="btn btn-primary btn-sm" (click)="save()" [disabled]="busy()">
        Download
      </button>
      @if (busy()) {
        <button type="button" class="btn btn-ghost btn-sm" (click)="cancel()">Cancel</button>
      }
    </div>

    @if (busy()) {
      <div class="progress" role="status" aria-live="polite">
        <progress [value]="fraction()" max="1" [attr.aria-label]="phaseLabel()"></progress>
        <span class="muted">{{ phaseLabel() }}</span>
      </div>
    }
    @if (error()) {
      <p class="alert alert-error" role="alert">
        <app-icon name="alert-circle" [size]="16" /><span>{{ error() }}</span>
      </p>
    }
    @if (shown(); as s) {
      @if (s.kind.kind === 'none') {
        <p class="muted note">
          There is no preview for this kind of file. Download it to open it in another app.
        </p>
      } @else {
        <app-file-preview [blob]="s.blob" [kind]="s.kind" [name]="name()" />
      }
    }
  `,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      gap: var(--space-4);
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
    }
    .progress {
      display: flex;
      align-items: center;
      gap: 10px;
      font-size: 13px;
    }
    progress {
      flex: 1;
      max-width: 320px;
      accent-color: var(--color-focus);
    }
    .note {
      font-size: 13px;
    }
  `,
})
export class FileViewer {
  private readonly store = inject(DocumentsStore);
  private readonly vault = inject(VaultSessionStore);

  readonly entry = input.required<FileEntry>();
  /** Starts a preview as soon as the viewer opens, as the attachment dialog wants. */
  readonly autoPreview = input(false);

  protected readonly busy = signal(false);
  protected readonly phase = signal<TransferPhase>('downloading');
  protected readonly fraction = signal(0);
  protected readonly error = signal('');
  protected readonly shown = signal<{ blob: Blob; kind: PreviewKind } | null>(null);
  protected readonly name = computed(() => this.entry().meta?.name ?? 'file');
  protected readonly phaseLabel = computed(() => {
    const pct = Math.round(this.fraction() * 100);
    const size = formatBytes(this.entry().meta?.size ?? this.entry().dto.size);
    return `Downloading and decrypting ${size}, ${pct} percent`;
  });

  private decrypted: { id: string; blob: Blob } | null = null;
  private abort: AbortController | null = null;

  constructor() {
    effect(() => {
      this.entry();
      this.vault.lockEpoch();
      untracked(() => {
        this.drop();
        if (this.autoPreview()) void this.preview();
      });
    });
    inject(DestroyRef).onDestroy(() => this.drop());
  }

  protected async preview(): Promise<void> {
    const blob = await this.decrypt();
    if (!blob) return;
    const head = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
    this.shown.set({ blob, kind: sniffPreview(head) });
  }

  protected async save(): Promise<void> {
    const blob = await this.decrypt();
    if (blob) saveBlob(blob, this.name());
  }

  protected cancel(): void {
    this.abort?.abort();
  }

  private async decrypt(): Promise<Blob | null> {
    const entry = this.entry();
    if (this.decrypted?.id === entry.id) return this.decrypted.blob;
    const epoch = this.vault.lockEpoch();
    this.abort = new AbortController();
    this.busy.set(true);
    this.error.set('');
    this.fraction.set(0);
    try {
      const blob = await this.store.download(
        entry,
        (phase, f) => {
          this.phase.set(phase);
          this.fraction.set(f);
        },
        this.abort.signal,
      );
      if (epoch !== this.vault.lockEpoch() || entry.id !== this.entry().id) return null;
      this.decrypted = { id: entry.id, blob };
      return blob;
    } catch (e) {
      if (!(e instanceof CancelledError) && !(e instanceof DOMException)) {
        const code = (e as { code?: unknown } | null)?.code;
        this.error.set(
          code === 'decrypt-failed' ||
            code === 'bad-envelope' ||
            (e as Error)?.message === 'file crypto failed'
            ? 'This file could not be decrypted. It may be damaged or incomplete.'
            : messageFor(e),
        );
      }
      return null;
    } finally {
      this.busy.set(false);
      this.abort = null;
    }
  }

  private drop(): void {
    this.abort?.abort();
    this.abort = null;
    this.decrypted = null;
    this.shown.set(null);
    this.error.set('');
    this.busy.set(false);
  }
}
