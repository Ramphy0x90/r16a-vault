import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  computed,
  effect,
  inject,
  input,
} from '@angular/core';

import type { PreviewKind } from '../core/files/preview';
import { PdfView } from './pdf-view';

/**
 * Shows decrypted content the sniffer allowed. Images use an object URL typed with the
 * sniffed type, never the uploader's, and the URL is revoked as soon as the image changes or
 * the preview closes.
 */
@Component({
  selector: 'app-file-preview',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [PdfView],
  template: `
    @switch (kind().kind) {
      @case ('image') {
        @if (imageUrl(); as url) {
          <img [src]="url" [alt]="'Preview of ' + name()" />
        }
      }
      @case ('pdf') {
        <app-pdf-view [data]="blob()" [label]="'Preview of ' + name()" />
      }
    }
  `,
  styles: `
    :host {
      display: block;
    }
    img {
      display: block;
      max-width: 100%;
      max-height: 70dvh;
      margin: 0 auto;
      border-radius: var(--radius-sm);
      object-fit: contain;
    }
  `,
})
export class FilePreview {
  readonly blob = input.required<Blob>();
  readonly kind = input.required<PreviewKind>();
  readonly name = input('');

  protected readonly imageUrl = computed(() => {
    const k = this.kind();
    return k.kind === 'image'
      ? URL.createObjectURL(new Blob([this.blob()], { type: k.mime }))
      : null;
  });
  private lastUrl: string | null = null;

  constructor() {
    effect(() => {
      const url = this.imageUrl();
      if (this.lastUrl && this.lastUrl !== url) URL.revokeObjectURL(this.lastUrl);
      this.lastUrl = url;
    });
    inject(DestroyRef).onDestroy(() => {
      if (this.lastUrl) URL.revokeObjectURL(this.lastUrl);
      this.lastUrl = null;
    });
  }
}
