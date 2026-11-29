import { type AbstractControl, type ValidationErrors, type ValidatorFn } from '@angular/forms';
import { isCommonPassword } from '@resolve/shared';

/** Same deny-list as the API (shared password policy), so users learn before submitting. */
export const notCommonPassword: ValidatorFn = (
  control: AbstractControl,
): ValidationErrors | null => {
  const value: unknown = control.value;
  return typeof value === 'string' && value.length > 0 && isCommonPassword(value)
    ? { server: 'This password is too common. Choose something less predictable.' }
    : null;
};

/** Group validator: `confirm` must equal `password`; the error is placed on `confirm`. */
export function passwordsMatch(password: string, confirm: string): ValidatorFn {
  return (group: AbstractControl): ValidationErrors | null => {
    const a = group.get(password);
    const b = group.get(confirm);
    if (!a || !b) return null;
    const mismatch = b.value !== '' && a.value !== b.value;
    const errors = { ...(b.errors ?? {}) };
    if (mismatch) errors['mismatch'] = 'The passwords do not match.';
    else delete errors['mismatch'];
    b.setErrors(Object.keys(errors).length ? errors : null, { emitEvent: false });
    return null;
  };
}
