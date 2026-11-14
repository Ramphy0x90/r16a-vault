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

import { MAX_FOLDER_NAME } from '@zaltys/vault-core';
import { messageFor } from '../core/api/api-error';
import { ToastService } from '../core/ui/toast.service';
import { Dialog } from '../shared/dialog';
import { Icon } from '../shared/icon';
import { CredentialsStore } from './credentials.store';

/** What the dialog is doing. Null `id` creates a folder, otherwise it renames that one. */
export interface FolderEdit {
  readonly id: string | null;
  readonly name: string;
}

/** Creates or renames a folder. The name is sealed on this device before it is sent. */
@Component({
  selector: 'app-folder-dialog',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ReactiveFormsModule, Dialog, Icon],
  template: `
    <app-dialog
      [heading]="renaming() ? 'Rename folder' : 'New folder'"
      description="Folder names are encrypted like everything else in your vault."
      [width]="420"
      [open]="!!edit()"
      (closed)="close()"
    >
      <form class="form" [formGroup]="form" (ngSubmit)="submit()" novalidate autocomplete="off">
        <div class="field">
          <label for="folder-name">Name</label>
          <input
            id="folder-name"
            class="input"
            formControlName="name"
            autocomplete="off"
            placeholder="e.g. Work"
            [attr.maxlength]="max"
            aria-describedby="folder-name-err"
            [attr.aria-invalid]="showErrors() && form.invalid ? 'true' : null"
          />
          @if (showErrors() && form.invalid) {
            <span id="folder-name-err" class="error-text">Give this folder a name.</span>
          }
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
            {{ renaming() ? 'Rename' : 'Create folder' }}
          </button>
        </footer>
      </form>
    </app-dialog>
  `,
  styles: `
    .form {
      display: flex;
      flex-direction: column;
      gap: 14px;
    }
    footer {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
      margin-top: 6px;
    }
  `,
})
export class FolderDialog {
  private readonly store = inject(CredentialsStore);
  private readonly toast = inject(ToastService);

  /** Null keeps the dialog closed. */
  readonly edit = input<FolderEdit | null>(null);
  readonly closed = output<void>();
  readonly created = output<string>();

  protected readonly max = MAX_FOLDER_NAME;
  protected readonly form = inject(NonNullableFormBuilder).group({
    // A name of only spaces is trimmed to nothing on save, so it counts as missing.
    name: [
      '',
      [Validators.required, Validators.pattern(/\S/), Validators.maxLength(MAX_FOLDER_NAME)],
    ],
  });
  protected readonly renaming = computed(() => !!this.edit()?.id);
  protected readonly busy = signal(false);
  protected readonly error = signal('');
  protected readonly showErrors = signal(false);

  constructor() {
    effect(() => {
      const edit = this.edit();
      if (edit) untracked(() => this.form.setValue({ name: edit.name }));
    });
  }

  protected async submit(): Promise<void> {
    const edit = this.edit();
    this.showErrors.set(true);
    if (!edit || this.form.invalid || this.busy()) return;
    const name = this.form.getRawValue().name.trim();
    this.busy.set(true);
    this.error.set('');
    try {
      if (edit.id) {
        await this.store.renameFolder(edit.id, name);
        this.close();
      } else {
        const id = await this.store.addFolder(name);
        this.toast.show(`${name} was created.`, 'success');
        this.close();
        this.created.emit(id);
      }
    } catch (e) {
      this.error.set(messageFor(e));
    } finally {
      this.busy.set(false);
    }
  }

  protected close(): void {
    this.form.reset();
    this.showErrors.set(false);
    this.error.set('');
    this.closed.emit();
  }
}
