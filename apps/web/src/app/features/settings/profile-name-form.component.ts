import {
  ChangeDetectionStrategy,
  Component,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { toSignal } from '@angular/core/rxjs-interop';
import {
  type AbstractControl,
  NonNullableFormBuilder,
  ReactiveFormsModule,
  type ValidationErrors,
} from '@angular/forms';
import { firstValueFrom } from 'rxjs';
import { toAppError } from '../../core/api/app-error';
import { AuthApi } from '../../core/identity/auth-api';
import { AuthService } from '../../core/identity/auth.service';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { TextFieldComponent } from '../../ui/forms/text-field.component';
import { applyServerErrors } from '../../ui/forms/server-errors';
import { maxLength, required } from '../../ui/forms/validators';
import { ToastService } from '../../ui/toast/toast.service';
import { MembersDirectory } from '../tickets/data/members-directory';

/** Same limit as the API (`profileDisplayNameSchema`). */
export const DISPLAY_NAME_MAX = 80;

// Control characters and bidi overrides are refused by the API too.
const UNSAFE = /[\p{Cc}‪-‮⁦-⁩]/u;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

/** Client-side mirror of the API rules, so most mistakes never leave the browser. */
export function displayNameRules(control: AbstractControl<string>): ValidationErrors | null {
  const value = control.value.trim();
  if (!value) return null; // `required` reports it
  if (UNSAFE.test(value)) return { displayName: 'Remove control or direction characters' };
  if (!LETTER_OR_DIGIT.test(value)) return { displayName: 'Use at least one letter or digit' };
  return null;
}

/**
 * Settings > Account: edit your display name. Teammates see the new name at once (members list,
 * assignee pickers and open dashboards are renamed by a realtime event).
 */
@Component({
  selector: 'rs-profile-name-form',
  imports: [ReactiveFormsModule, ButtonDirective, CalloutComponent, TextFieldComponent],
  template: `
    <form
      class="section-body"
      [formGroup]="form"
      (ngSubmit)="save()"
      novalidate
      data-testid="profile-name-form"
    >
      <div class="form-grid">
        <rs-text-field
          formControlName="displayName"
          label="Display name"
          autocomplete="name"
          [hint]="'Shown to teammates on tickets and assignments. Up to ' + max + ' characters.'"
        />
      </div>
      @if (error(); as message) {
        <rs-callout class="spaced" tone="danger" [live]="true">{{ message }}</rs-callout>
      }
      <div class="form-actions">
        @if (saved()) {
          <span class="saved" role="status" data-testid="profile-name-saved">Name saved</span>
        }
        <button
          type="submit"
          rsButton
          variant="primary"
          [loading]="saving()"
          [disabled]="!changed()"
        >
          Save name
        </button>
      </div>
    </form>
  `,
  styles: `
    .saved {
      color: var(--rs-success-fg);
      font: var(--rs-text-caption);
    }
  `,
  styleUrl: './settings.shared.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ProfileNameFormComponent {
  private readonly auth = inject(AuthService);
  private readonly api = inject(AuthApi);
  private readonly toast = inject(ToastService);
  private readonly directory = inject(MembersDirectory);

  protected readonly max = DISPLAY_NAME_MAX;
  protected readonly saving = signal(false);
  protected readonly saved = signal(false);
  protected readonly error = signal<string | null>(null);

  protected readonly form = inject(NonNullableFormBuilder).group({
    displayName: ['', [required, maxLength(DISPLAY_NAME_MAX), displayNameRules]],
  });

  private readonly value = toSignal(this.form.controls.displayName.valueChanges, {
    initialValue: '',
  });
  protected readonly changed = computed(
    () => this.value().trim().normalize('NFC') !== (this.auth.user()?.displayName ?? ''),
  );

  constructor() {
    // Follow the signed-in user (initial load, another tab's change via a reload).
    effect(() => {
      const name = this.auth.user()?.displayName ?? '';
      if (!this.form.dirty) this.form.controls.displayName.setValue(name);
    });
    // "Name saved" stays until the person types a different name.
    this.form.controls.displayName.valueChanges.subscribe((value) => {
      if (value.trim().normalize('NFC') !== this.auth.user()?.displayName) this.saved.set(false);
    });
  }

  protected async save(): Promise<void> {
    this.error.set(null);
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }
    if (!this.changed()) return;
    this.saving.set(true);
    try {
      const displayName = this.form.controls.displayName.value.trim();
      const { user } = await firstValueFrom(this.api.updateProfile({ displayName }));
      this.auth.applyUser(user);
      this.directory.rename(user.id, user.displayName);
      this.form.reset({ displayName: user.displayName });
      this.saved.set(true);
      this.toast.success('Name saved', { description: 'Teammates now see your new name.' });
    } catch (err: unknown) {
      this.error.set(applyServerErrors(this.form, toAppError(err)));
    } finally {
      this.saving.set(false);
    }
  }
}
