import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';

import { messageFor } from '../core/api/api-error';
import { ApiService } from '../core/api/api.service';
import type { StorageUsage } from '../core/api/api.types';
import { formatBytes } from '../core/files/preview';

/**
 * Encrypted storage used against the quota. The figure counts ciphertext, which is what the
 * server stores, and includes uploads that are still running.
 */
@Component({
  selector: 'app-storage-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (error()) {
      <div class="state" role="alert">
        <span>{{ error() }}</span>
        <button type="button" class="btn btn-secondary btn-sm" (click)="load()">Try again</button>
      </div>
    } @else if (usage(); as u) {
      @if (u.filesEnabled) {
        <div class="row">
          <span id="storage-label">Files</span>
          <span class="tabular muted">{{ summary() }}</span>
        </div>
        <div
          class="meter"
          role="meter"
          aria-labelledby="storage-label"
          [attr.aria-valuenow]="u.bytesUsed"
          aria-valuemin="0"
          [attr.aria-valuemax]="u.bytesQuota"
          [attr.aria-valuetext]="summary()"
        >
          <span class="fill" [class.full]="ratio() >= 0.9" [style.width.%]="ratio() * 100"></span>
        </div>
        <p class="desc">
          {{ u.fileCount }} of {{ u.maxFiles }} files, {{ u.noteCount }} of {{ u.maxNotes }} notes.
          Files up to {{ maxFile() }} each.
        </p>
      } @else {
        <p class="desc">
          {{ u.noteCount }} of {{ u.maxNotes }} notes. File storage is not set up on this server.
        </p>
      }
    } @else {
      <div class="state" role="status">
        <span class="spinner" aria-hidden="true"></span> Loading…
      </div>
    }
  `,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .row {
      display: flex;
      justify-content: space-between;
      gap: 12px;
      font-size: 14px;
    }
    .meter {
      height: 8px;
      border-radius: 999px;
      background: var(--color-surface-3);
      overflow: hidden;
    }
    .fill {
      display: block;
      height: 100%;
      border-radius: inherit;
      background: var(--color-focus);
    }
    .fill.full {
      background: var(--color-danger);
    }
    .desc {
      font-size: 13px;
      color: var(--color-text-muted);
    }
    .state {
      display: flex;
      align-items: center;
      gap: 10px;
      font-size: 13px;
    }
  `,
})
export class StoragePanel {
  private readonly api = inject(ApiService);

  protected readonly usage = signal<StorageUsage | null>(null);
  protected readonly error = signal('');
  protected readonly ratio = computed(() => {
    const u = this.usage();
    return u && u.bytesQuota > 0 ? Math.min(1, u.bytesUsed / u.bytesQuota) : 0;
  });
  protected readonly summary = computed(() => {
    const u = this.usage();
    return u ? `${formatBytes(u.bytesUsed)} of ${formatBytes(u.bytesQuota)} used` : '';
  });
  protected readonly maxFile = computed(() => formatBytes(this.usage()?.maxFileBytes ?? 0));

  constructor() {
    void this.load();
  }

  protected async load(): Promise<void> {
    this.error.set('');
    try {
      this.usage.set(await this.api.storageUsage());
    } catch (e) {
      this.error.set(messageFor(e));
    }
  }
}
