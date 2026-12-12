import {
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  ElementRef,
  effect,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';

/** Pages beyond this are not drawn, the user can download the file to read the rest. */
const MAX_PAGES = 50;
const ASSETS = '/assets/pdfjs/';

/**
 * Draws a decrypted PDF onto canvases with pdf.js, loaded only when a preview opens. Only the
 * core renderer runs. There is no text, annotation, form or scripting layer, fonts are drawn
 * as paths instead of being installed into the page, and nothing from the file becomes DOM.
 */
@Component({
  selector: 'app-pdf-view',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (state() === 'loading') {
      <p class="state" role="status"><span class="spinner" aria-hidden="true"></span> Rendering…</p>
    } @else if (state() === 'error') {
      <p class="state" role="alert">
        This PDF could not be shown. Download it to open it elsewhere.
      </p>
    }
    @if (truncated()) {
      <p class="note muted">Showing the first {{ maxPages }} pages.</p>
    }
    <div #pages class="pages" [attr.aria-label]="label()" role="document"></div>
  `,
  styles: `
    :host {
      display: block;
    }
    .pages {
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 12px;
    }
    .pages ::ng-deep canvas {
      max-width: 100%;
      height: auto;
      border-radius: var(--radius-sm);
      box-shadow: var(--shadow-sm);
      background: white;
    }
    .state,
    .note {
      display: flex;
      align-items: center;
      gap: 10px;
      font-size: 13px;
    }
  `,
})
export class PdfView {
  readonly data = input.required<Blob>();
  readonly label = input('PDF preview');

  protected readonly state = signal<'loading' | 'ready' | 'error'>('loading');
  protected readonly truncated = signal(false);
  protected readonly maxPages = MAX_PAGES;
  private readonly pages = viewChild.required<ElementRef<HTMLDivElement>>('pages');
  private teardown: (() => void) | null = null;

  constructor() {
    effect(() => {
      const blob = this.data();
      void this.render(blob);
    });
    inject(DestroyRef).onDestroy(() => this.stop());
  }

  private async render(blob: Blob): Promise<void> {
    this.stop();
    this.state.set('loading');
    let cancelled = false;
    const worker = new Worker(new URL('./pdf.worker', import.meta.url), { type: 'module' });
    const disposers: (() => void)[] = [() => (cancelled = true), () => worker.terminate()];
    this.teardown = () => disposers.forEach((d) => d());
    try {
      const pdfjs = await import('pdfjs-dist');
      const pdfWorker = pdfjs.PDFWorker.create({ port: worker });
      disposers.unshift(() => pdfWorker.destroy());
      const data = new Uint8Array(await blob.arrayBuffer());
      const task = pdfjs.getDocument({
        data,
        worker: pdfWorker,
        // pdf.js 6 has no eval path left and the CSP forbids eval anyway. The option is
        // set explicitly so a future build that reintroduces it stays off.
        ...({ isEvalSupported: false } as object),
        enableXfa: false,
        disableFontFace: true,
        useSystemFonts: false,
        wasmUrl: `${ASSETS}wasm/`,
        standardFontDataUrl: `${ASSETS}standard_fonts/`,
        cMapUrl: `${ASSETS}cmaps/`,
      });
      disposers.unshift(() => void task.destroy());
      const doc = await task.promise;
      const host = this.pages().nativeElement;
      host.replaceChildren();
      const count = Math.min(doc.numPages, MAX_PAGES);
      this.truncated.set(doc.numPages > MAX_PAGES);
      const width = Math.max(320, host.clientWidth || 720);
      for (let n = 1; n <= count && !cancelled; n++) {
        const page = await doc.getPage(n);
        const base = page.getViewport({ scale: 1 });
        const scale = Math.min(2, (width / base.width) * (globalThis.devicePixelRatio || 1));
        const viewport = page.getViewport({ scale });
        const canvas = document.createElement('canvas');
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        canvas.setAttribute('aria-label', `Page ${n} of ${doc.numPages}`);
        canvas.setAttribute('role', 'img');
        host.append(canvas);
        await page.render({ canvas, viewport, annotationMode: pdfjs.AnnotationMode.DISABLE })
          .promise;
        page.cleanup();
      }
      if (!cancelled) this.state.set('ready');
    } catch {
      if (!cancelled) this.state.set('error');
    }
  }

  private stop(): void {
    this.teardown?.();
    this.teardown = null;
    const host = this.pages()?.nativeElement;
    // Drawn pages are plaintext. Shrinking the canvases releases their pixels.
    host?.querySelectorAll('canvas').forEach((c) => {
      c.width = 0;
      c.height = 0;
    });
    host?.replaceChildren();
  }
}
