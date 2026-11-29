import { type AbstractControl, type FormGroup } from '@angular/forms';
import { type AppError, fieldErrors } from '../../core/api/app-error';

/**
 * Puts server validation messages on the matching controls (`{ server: message }`, shown by the
 * field components) and returns the message for the form-level notice. Field names follow the
 * request body (`body.email` -> `email`); `aliases` maps body fields to differently named controls.
 */
export function applyServerErrors(
  form: FormGroup,
  error: AppError,
  aliases: Record<string, string> = {},
): string {
  const fields = fieldErrors(error);
  let placed = 0;
  for (const [field, message] of Object.entries(fields)) {
    const control: AbstractControl | null = form.get(aliases[field] ?? field);
    if (!control) continue;
    control.setErrors({ ...control.errors, server: sentence(message) });
    control.markAsTouched();
    placed++;
  }
  if (error.code === 'VALIDATION_FAILED' && placed > 0) return 'Check the highlighted fields.';
  return error.message;
}

/** "must be at least 10 characters" -> "Must be at least 10 characters." */
function sentence(message: string): string {
  const trimmed = message.trim();
  if (!trimmed) return trimmed;
  const capital = trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
  return /[.!?]$/.test(capital) ? capital : `${capital}.`;
}
