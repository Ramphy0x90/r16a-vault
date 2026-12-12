import { ChangeDetectionStrategy, Component, computed, input, output } from '@angular/core';

import { formatBytes } from '../core/files/preview';
import { Icon, type IconName } from '../shared/icon';
import { titleOf, type DocumentEntry } from './documents.store';

/** One row of the Documents list. Presentational, it only reports that the user picked it. */
@Component({
  selector: 'app-document-row',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon],
  template: `
    <button
      type="button"
      class="row-btn"
      [class.selected]="selected()"
      [attr.aria-current]="selected() ? 'true' : null"
      [attr.aria-controls]="detailsId()"
      (click)="picked.emit()"
    >
      @if (title(); as t) {
        <span class="badge" aria-hidden="true"><app-icon [name]="icon()" [size]="17" /></span>
        <span class="text">
          <span class="name">{{ t }}</span>
          <span class="sub">{{ subtitle() }}</span>
        </span>
      } @else {
        <span class="badge broken"><app-icon name="alert-triangle" [size]="16" /></span>
        <span class="text">
          <span class="name">Unreadable item</span>
          <span class="sub">Could not be decrypted, it may have been tampered with.</span>
        </span>
      }
    </button>
  `,
  styles: `
    :host {
      display: block;
    }
    .row-btn {
      display: flex;
      align-items: center;
      gap: 12px;
      width: 100%;
      min-height: 52px;
      padding: 8px 10px;
      border: 0;
      border-radius: var(--radius-sm);
      background: transparent;
      color: inherit;
      font: inherit;
      text-align: left;
      cursor: pointer;
      transition: background-color 120ms ease;
    }
    .row-btn.selected {
      background: var(--color-surface-3);
    }
    @media (hover: hover) and (pointer: fine) {
      .row-btn:hover:not(.selected) {
        background: var(--color-surface-2);
      }
    }
    .row-btn:focus-visible {
      outline-offset: -2px;
    }
    .badge {
      display: inline-grid;
      flex-shrink: 0;
      place-items: center;
      width: 32px;
      height: 32px;
      border-radius: 9px;
      background: var(--color-surface-3);
      color: var(--color-text-muted);
    }
    .broken {
      background: var(--color-danger-soft);
      color: var(--color-danger);
    }
    .text {
      display: flex;
      flex-direction: column;
      min-width: 0;
      flex: 1;
    }
    .name,
    .sub {
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .name {
      font-weight: 500;
    }
    .sub {
      font-size: 12.5px;
      color: var(--color-text-muted);
    }
  `,
})
export class DocumentRow {
  readonly entry = input.required<DocumentEntry>();
  readonly selected = input(false);
  readonly detailsId = input.required<string>();
  /** Name of the credential a file is attached to, resolved by the container. */
  readonly attachedTo = input<string | null>(null);
  readonly picked = output<void>();

  protected readonly title = computed(() => titleOf(this.entry()));
  protected readonly icon = computed<IconName>(() => {
    const e = this.entry();
    if (e.kind === 'note') return 'file-text';
    return e.meta?.type.startsWith('image/') ? 'photo' : 'file';
  });
  protected readonly subtitle = computed(() => {
    const e = this.entry();
    if (e.kind === 'note') return 'Secure note';
    const parts = [formatBytes(e.meta?.size ?? 0)];
    const owner = this.attachedTo();
    if (owner) parts.push(`Attached to ${owner}`);
    return parts.join(' · ');
  });
}
