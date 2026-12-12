import { ChangeDetectionStrategy, Component, computed, inject, input, signal } from '@angular/core';

import { messageFor } from '../core/api/api-error';
import { formatBytes } from '../core/files/preview';
import { ToastService } from '../core/ui/toast.service';
import { Dialog } from '../shared/dialog';
import { Icon } from '../shared/icon';
import { DocumentsStore, type FileEntry } from './documents.store';
import { FileViewer } from './file-viewer';
import { UploadDialog } from './upload-dialog';

/**
 * Files attached to one credential, shown on its detail. Opening one previews it in a dialog,
 * which also offers the download. Only rendered when the server has file storage.
 */
@Component({
  selector: 'app-attachments-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Dialog, Icon, FileViewer, UploadDialog],
  template: `
    <section class="card panel" aria-labelledby="attachments-title">
      <header>
        <h3 id="attachments-title">Attachments</h3>
        <button type="button" class="btn btn-secondary btn-sm" (click)="uploading.set(true)">
          Add file
        </button>
      </header>
      @if (files().length) {
        <ul>
          @for (f of files(); track f.id) {
            <li>
              <button type="button" class="open" (click)="viewing.set(f)">
                <span class="name">{{ f.meta?.name ?? 'Unreadable file' }}</span>
                <span class="size tabular">{{ formatBytes(f.meta?.size ?? 0) }}</span>
              </button>
              <button
                type="button"
                class="icon-btn"
                [attr.aria-label]="'Delete ' + (f.meta?.name ?? 'file')"
                title="Delete"
                (click)="removing.set(f)"
              >
                <app-icon name="trash" [size]="16" />
              </button>
            </li>
          }
        </ul>
      } @else {
        <p class="muted none">No files attached. Add a contract, a statement or a scan.</p>
      }
      @if (error()) {
        <p class="alert alert-error" role="alert">
          <app-icon name="alert-circle" [size]="16" /><span>{{ error() }}</span>
        </p>
      }
    </section>

    <app-upload-dialog
      [open]="uploading()"
      [credentialId]="credentialId()"
      [credentialName]="credentialName()"
      (closed)="uploading.set(false)"
    />
    <app-dialog
      [heading]="viewing()?.meta?.name ?? 'Attachment'"
      [width]="760"
      [open]="!!viewing()"
      (closed)="viewing.set(null)"
    >
      @if (viewing(); as f) {
        <app-file-viewer [entry]="f" [autoPreview]="true" />
      }
    </app-dialog>
    <app-dialog
      heading="Delete attachment?"
      [description]="
        'Delete ' + (removing()?.meta?.name ?? 'this file') + '? This cannot be undone.'
      "
      [width]="420"
      [open]="!!removing()"
      (closed)="removing.set(null)"
    >
      <div class="confirm-actions">
        <button type="button" class="btn btn-secondary" (click)="removing.set(null)">Cancel</button>
        <button type="button" class="btn btn-danger" (click)="remove()" [disabled]="busy()">
          Delete file
        </button>
      </div>
    </app-dialog>
  `,
  styles: `
    .panel {
      margin: 0;
      padding: 8px 8px 8px 16px;
    }
    header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      min-height: 40px;
    }
    h3 {
      font-size: 13px;
      font-weight: 500;
      color: var(--color-text-muted);
    }
    ul {
      margin: 0;
      padding: 0;
      list-style: none;
    }
    li {
      display: flex;
      align-items: center;
      gap: 4px;
      border-top: 1px solid var(--color-border-subtle);
    }
    .open {
      display: flex;
      flex: 1;
      align-items: center;
      gap: 12px;
      min-width: 0;
      min-height: 44px;
      padding: 0;
      border: 0;
      background: transparent;
      color: var(--color-link);
      font: inherit;
      text-align: left;
      cursor: pointer;
    }
    .name {
      flex: 1;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .size {
      font-size: 12.5px;
      color: var(--color-text-muted);
    }
    .none {
      padding: 4px 0 8px;
      font-size: 13px;
    }
    .confirm-actions {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
    }
  `,
})
export class AttachmentsPanel {
  private readonly store = inject(DocumentsStore);
  private readonly toast = inject(ToastService);

  readonly credentialId = input.required<string>();
  readonly credentialName = input.required<string>();

  protected readonly files = computed(() => this.store.attachmentsOf(this.credentialId()));
  protected readonly uploading = signal(false);
  protected readonly viewing = signal<FileEntry | null>(null);
  protected readonly removing = signal<FileEntry | null>(null);
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected readonly formatBytes = formatBytes;

  protected async remove(): Promise<void> {
    const f = this.removing();
    if (!f) return;
    this.busy.set(true);
    this.error.set('');
    try {
      await this.store.removeFile(f.id);
      this.toast.show(`${f.meta?.name ?? 'The file'} was deleted.`, 'success');
    } catch (e) {
      this.error.set(messageFor(e));
    } finally {
      this.removing.set(null);
      this.busy.set(false);
    }
  }
}
