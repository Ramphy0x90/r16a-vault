import {
  ChangeDetectionStrategy,
  Component,
  ElementRef,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
  viewChild,
} from '@angular/core';

import { messageFor } from '../core/api/api-error';
import { CancelledError } from '../core/crypto/file-crypto.service';
import type { TransferPhase } from '../core/files/file-transfer.service';
import { formatBytes } from '../core/files/preview';
import { ToastService } from '../core/ui/toast.service';
import { VaultSessionStore } from '../core/vault/vault-session.store';
import { Dialog } from '../shared/dialog';
import { Icon } from '../shared/icon';
import { DocumentsStore } from './documents.store';

/**
 * Picks a file, encrypts it in the file worker and uploads the ciphertext with progress. Cancel
 * stops whichever step is running and the half made upload is deleted on the server.
 */
@Component({
  selector: 'app-upload-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Dialog, Icon],
  template: `
    <app-dialog
      [heading]="credentialName() ? 'Attach a file' : 'Upload a file'"
      [description]="description()"
      [width]="460"
      [open]="open()"
      (closed)="close()"
    >
      <!-- Rendered only while open, so two upload dialogs on one page never share ids. -->
      @if (open()) {
        <div class="form">
          <div class="field">
            <label for="upload-file">File</label>
            <input
              #picker
              id="upload-file"
              class="input"
              type="file"
              [disabled]="busy()"
              (change)="pick(picker)"
              aria-describedby="upload-hint"
            />
            <span id="upload-hint" class="hint"
              >Up to {{ limit() }}. Encrypted on this device first.</span
            >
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
          <footer>
            <button type="button" class="btn btn-secondary" (click)="close()">
              {{ busy() ? 'Cancel upload' : 'Cancel' }}
            </button>
            <button
              type="button"
              class="btn btn-primary"
              [disabled]="busy() || !file()"
              (click)="upload()"
            >
              Upload
            </button>
          </footer>
        </div>
      }
    </app-dialog>
  `,
  styles: `
    .form {
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .hint {
      font-size: 12px;
      color: var(--color-text-muted);
    }
    .progress {
      display: flex;
      flex-direction: column;
      gap: 6px;
      font-size: 13px;
    }
    progress {
      width: 100%;
      accent-color: var(--color-focus);
    }
    footer {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
      margin-top: 6px;
    }
  `,
})
export class UploadDialog {
  private readonly store = inject(DocumentsStore);
  private readonly toast = inject(ToastService);
  private readonly vault = inject(VaultSessionStore);
  private readonly picker = viewChild<ElementRef<HTMLInputElement>>('picker');

  readonly open = input(false);
  /** Attaches the upload to this credential. Null uploads a standalone file. */
  readonly credentialId = input<string | null>(null);
  readonly credentialName = input<string | null>(null);
  readonly closed = output<void>();
  readonly uploaded = output<string>();

  protected readonly file = signal<File | null>(null);
  protected readonly busy = signal(false);
  protected readonly phase = signal<TransferPhase>('encrypting');
  protected readonly fraction = signal(0);
  protected readonly error = signal('');
  protected readonly limit = computed(() =>
    formatBytes(this.store.usage()?.maxFileBytes ?? 25 * 1024 * 1024),
  );
  protected readonly description = computed(() => {
    const name = this.credentialName();
    return name
      ? `The file is encrypted and attached to ${name}. Deleting ${name} deletes it too.`
      : 'The file name, type and content are encrypted before anything is sent.';
  });
  protected readonly phaseLabel = computed(() => {
    const pct = Math.round(this.fraction() * 100);
    return `${this.phase() === 'encrypting' ? 'Encrypting' : 'Uploading'}, ${pct} percent`;
  });

  private abort: AbortController | null = null;

  constructor() {
    effect(() => {
      this.vault.lockEpoch();
      untracked(() => this.abort?.abort());
    });
  }

  protected pick(input: HTMLInputElement): void {
    const f = input.files?.[0] ?? null;
    this.error.set('');
    const max = this.store.usage()?.maxFileBytes;
    if (f && max && f.size > max) {
      this.error.set(`This file is larger than ${formatBytes(max)}, the most this server accepts.`);
      this.file.set(null);
      return;
    }
    this.file.set(f);
  }

  protected async upload(): Promise<void> {
    const file = this.file();
    if (!file || this.busy()) return;
    this.abort = new AbortController();
    this.busy.set(true);
    this.error.set('');
    this.fraction.set(0);
    try {
      const entry = await this.store.upload(
        file,
        this.credentialId(),
        (phase, f) => {
          this.phase.set(phase);
          this.fraction.set(f);
        },
        this.abort.signal,
      );
      this.toast.show(`${entry.meta?.name ?? 'The file'} was uploaded.`, 'success');
      this.reset();
      this.closed.emit();
      this.uploaded.emit(entry.id);
    } catch (e) {
      if (!(e instanceof CancelledError) && !(e instanceof DOMException))
        this.error.set(messageFor(e));
    } finally {
      this.busy.set(false);
      this.abort = null;
    }
  }

  protected close(): void {
    this.abort?.abort();
    this.reset();
    this.closed.emit();
  }

  private reset(): void {
    this.file.set(null);
    this.error.set('');
    this.fraction.set(0);
    const el = this.picker()?.nativeElement;
    if (el) el.value = '';
  }
}
