import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  input,
  output,
  signal,
  untracked,
} from '@angular/core';
import { NonNullableFormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { toSignal } from '@angular/core/rxjs-interop';

import { MAX_NOTE_BODY_BYTES, MAX_NOTE_TITLE } from '@zaltys/vault-core';
import { messageFor } from '../core/api/api-error';
import { ToastService } from '../core/ui/toast.service';
import { Dialog } from '../shared/dialog';
import { Icon } from '../shared/icon';
import { DocumentsStore, type OpenedNote } from './documents.store';

/** Null `note` writes a new note, otherwise it edits that one against its version. */
export interface NoteEdit {
  readonly note: OpenedNote | null;
}

const encoder = new TextEncoder();

/** Creates or edits a secure note. Both fields are sealed on this device before they are sent. */
@Component({
  selector: 'app-note-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ReactiveFormsModule, Dialog, Icon],
  template: `
    <app-dialog
      [heading]="editing() ? 'Edit note' : 'New note'"
      description="For recovery codes, keys, PINs and anything else that is not a login."
      [width]="560"
      [open]="!!edit()"
      (closed)="close()"
    >
      <!-- Rendered only while open, so a closed dialog keeps no plaintext and no duplicate ids. -->
      @if (edit()) {
        <form class="form" [formGroup]="form" (ngSubmit)="submit()" novalidate autocomplete="off">
          <div class="field">
            <label for="note-title">Title</label>
            <input
              id="note-title"
              class="input"
              formControlName="title"
              autocomplete="off"
              placeholder="e.g. GitHub recovery codes"
              [attr.maxlength]="maxTitle"
              aria-describedby="note-title-err"
              [attr.aria-invalid]="showErrors() && form.controls.title.invalid ? 'true' : null"
            />
            @if (showErrors() && form.controls.title.invalid) {
              <span id="note-title-err" class="error-text">Give this note a title.</span>
            }
          </div>
          <div class="field">
            <label for="note-body">Note</label>
            <textarea
              id="note-body"
              class="input body"
              formControlName="body"
              rows="10"
              spellcheck="false"
              autocomplete="off"
              aria-describedby="note-body-hint"
              [attr.aria-invalid]="tooLong() ? 'true' : null"
            ></textarea>
            <span id="note-body-hint" class="hint" [class.error-text]="tooLong()">
              {{ tooLong() ? 'This note is too long to save.' : '' }}
              <span class="tabular">{{ bytes() }} / {{ maxBody }}</span> bytes
            </span>
          </div>
          @if (error()) {
            <p class="alert alert-error" role="alert">
              <app-icon name="alert-circle" [size]="16" /><span>{{ error() }}</span>
            </p>
          }
          <footer>
            <button type="button" class="btn btn-secondary" (click)="close()">Cancel</button>
            <button type="submit" class="btn btn-primary" [disabled]="busy()">
              @if (busy()) {
                <span class="spinner" aria-hidden="true"></span>
              }
              {{ editing() ? 'Save' : 'Create note' }}
            </button>
          </footer>
        </form>
      }
    </app-dialog>
  `,
  styles: `
    .form {
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    .body {
      min-height: 200px;
      resize: vertical;
      font-family: var(--font-mono);
      font-size: 13px;
      line-height: 1.5;
    }
    .hint {
      align-self: flex-end;
      font-size: 12px;
      color: var(--color-text-muted);
    }
    footer {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
      margin-top: 6px;
    }
  `,
})
export class NoteDialog {
  private readonly store = inject(DocumentsStore);
  private readonly toast = inject(ToastService);

  /** Null keeps the dialog closed. */
  readonly edit = input<NoteEdit | null>(null);
  readonly closed = output<void>();
  readonly saved = output<OpenedNote | string>();

  protected readonly maxTitle = MAX_NOTE_TITLE;
  protected readonly maxBody = MAX_NOTE_BODY_BYTES;
  protected readonly form = inject(NonNullableFormBuilder).group({
    title: [
      '',
      [Validators.required, Validators.pattern(/\S/), Validators.maxLength(MAX_NOTE_TITLE)],
    ],
    body: [''],
  });
  private readonly bodyValue = toSignal(this.form.controls.body.valueChanges, { initialValue: '' });
  protected readonly bytes = computed(() => encoder.encode(this.bodyValue()).length);
  protected readonly tooLong = computed(() => this.bytes() > MAX_NOTE_BODY_BYTES);
  protected readonly editing = computed(() => !!this.edit()?.note);
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected readonly showErrors = signal(false);

  constructor() {
    effect(() => {
      const edit = this.edit();
      if (!edit) return;
      untracked(() =>
        this.form.setValue({
          title: edit.note?.meta.title ?? '',
          body: edit.note?.secret.body ?? '',
        }),
      );
    });
  }

  protected async submit(): Promise<void> {
    const edit = this.edit();
    this.showErrors.set(true);
    if (!edit || this.form.invalid || this.tooLong() || this.busy()) return;
    const { title, body } = this.form.getRawValue();
    this.busy.set(true);
    this.error.set('');
    try {
      if (edit.note) {
        const updated = await this.store.updateNote(edit.note, title.trim(), body);
        this.close();
        this.saved.emit(updated);
      } else {
        const id = await this.store.addNote({ title: title.trim() }, { body });
        this.toast.show(`${title.trim()} was created.`, 'success');
        this.close();
        this.saved.emit(id);
      }
    } catch (e) {
      this.error.set(messageFor(e));
    } finally {
      this.busy.set(false);
    }
  }

  /** The form holds plaintext, so it is cleared every time the dialog closes. */
  protected close(): void {
    this.form.reset({ title: '', body: '' });
    this.showErrors.set(false);
    this.error.set('');
    this.closed.emit();
  }
}
