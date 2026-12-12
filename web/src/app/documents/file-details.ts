import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  input,
  output,
  signal,
} from '@angular/core';

import { messageFor } from '../core/api/api-error';
import { formatBytes } from '../core/files/preview';
import { ToastService } from '../core/ui/toast.service';
import { CredentialsStore } from '../credentials/credentials.store';
import { Dialog } from '../shared/dialog';
import { Icon } from '../shared/icon';
import { DETAIL_STYLES } from './detail.styles';
import { DocumentsStore, type FileEntry } from './documents.store';
import { FileViewer } from './file-viewer';

/** Detail pane for one file. Preview and download run through the file viewer. */
@Component({
  selector: 'app-file-details',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Dialog, Icon, FileViewer],
  template: `
    <header class="head">
      <div class="titles">
        <h2>{{ entry().meta?.name }}</h2>
        <span class="sub">{{ subtitle() }}</span>
      </div>
      <div class="head-actions">
        <button type="button" class="btn btn-danger-ghost btn-sm" (click)="confirming.set(true)">
          Delete
        </button>
      </div>
    </header>

    <app-file-viewer [entry]="entry()" />

    @if (credentials.entries().length) {
      <div class="field attach">
        <label for="file-attach">Attached to</label>
        <select #sel id="file-attach" class="input" [disabled]="moving()" (change)="attach(sel)">
          <option value="" [selected]="!entry().dto.credentialId">No credential</option>
          @for (c of credentialOptions(); track c.id) {
            <option [value]="c.id" [selected]="c.id === entry().dto.credentialId">
              {{ c.name }}
            </option>
          }
        </select>
      </div>
    }
    @if (error()) {
      <p class="alert alert-error" role="alert">
        <app-icon name="alert-circle" [size]="16" /><span>{{ error() }}</span>
      </p>
    }
    <p class="footnote">
      Encrypted on this device with a key of its own. The server never sees the name, type or
      content.
    </p>

    <app-dialog
      heading="Delete file?"
      [description]="'Delete ' + (entry().meta?.name ?? 'this file') + '? This cannot be undone.'"
      [width]="420"
      [open]="confirming()"
      (closed)="confirming.set(false)"
    >
      <div class="confirm-actions">
        <button type="button" class="btn btn-secondary" (click)="confirming.set(false)">
          Cancel
        </button>
        <button type="button" class="btn btn-danger" (click)="remove()" [disabled]="busy()">
          Delete file
        </button>
      </div>
    </app-dialog>
  `,
  styles: [
    DETAIL_STYLES,
    `
      .attach {
        max-width: 320px;
      }
    `,
  ],
})
export class FileDetails {
  private readonly store = inject(DocumentsStore);
  private readonly toast = inject(ToastService);
  protected readonly credentials = inject(CredentialsStore);

  readonly entry = input.required<FileEntry>();
  readonly deleted = output<void>();

  protected readonly busy = signal(false);
  protected readonly moving = signal(false);
  protected readonly error = signal('');
  protected readonly confirming = signal(false);
  protected readonly subtitle = computed(() => {
    const m = this.entry().meta;
    return [m?.type || 'File', formatBytes(m?.size ?? 0)].join(' · ');
  });
  protected readonly credentialOptions = computed(() =>
    this.credentials
      .entries()
      .filter((c) => c.meta)
      .map((c) => ({ id: c.id, name: c.meta?.name ?? '' }))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' })),
  );

  protected async attach(select: HTMLSelectElement): Promise<void> {
    this.moving.set(true);
    this.error.set('');
    try {
      await this.store.attach(this.entry().id, select.value || null);
    } catch (e) {
      this.error.set(messageFor(e));
      select.value = this.entry().dto.credentialId ?? '';
    } finally {
      this.moving.set(false);
    }
  }

  protected async remove(): Promise<void> {
    this.busy.set(true);
    try {
      const name = this.entry().meta?.name ?? 'The file';
      await this.store.removeFile(this.entry().id);
      this.confirming.set(false);
      this.toast.show(`${name} was deleted.`, 'success');
      this.deleted.emit();
    } catch (e) {
      this.confirming.set(false);
      this.error.set(messageFor(e));
    } finally {
      this.busy.set(false);
    }
  }
}
