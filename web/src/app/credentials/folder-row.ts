import { ChangeDetectionStrategy, Component, input, output } from '@angular/core';

import { Icon } from '../shared/icon';
import type { FolderEntry } from './credentials.store';

/** One folder in the list. Presentational, it only reports that the user opened it. */
@Component({
  selector: 'app-folder-row',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [Icon],
  template: `
    <button type="button" class="row-btn folder-btn" (click)="opened.emit()">
      <span class="tile" [class.broken]="folder().name === null">
        <app-icon [name]="folder().name === null ? 'alert-triangle' : 'folder'" [size]="17" />
      </span>
      <span class="text">
        <span class="name">{{ folder().name ?? 'Unreadable folder' }}</span>
        <span class="sub">
          @switch (folder().count) {
            @case (0) {
              Empty
            }
            @case (1) {
              1 credential
            }
            @default {
              {{ folder().count }} credentials
            }
          }
        </span>
      </span>
      <app-icon class="chevron" name="chevron-right" [size]="16" />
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
    @media (hover: hover) and (pointer: fine) {
      .row-btn:hover {
        background: var(--color-surface-2);
      }
    }
    .row-btn:focus-visible {
      outline-offset: -2px;
    }
    .tile {
      display: inline-grid;
      place-items: center;
      flex-shrink: 0;
      width: 32px;
      height: 32px;
      border-radius: 9px;
      background: var(--color-surface-3);
      color: var(--color-text-muted);
    }
    .tile.broken {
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
    .chevron {
      color: var(--color-text-muted);
    }
  `,
})
export class FolderRow {
  readonly folder = input.required<FolderEntry>();
  readonly opened = output<void>();
}
