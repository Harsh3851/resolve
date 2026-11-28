import { type ValidationErrors } from '@angular/forms';

/** Override messages per validator key; a function receives the validator's error value. */
export type ErrorMessages = Partial<Record<string, string | ((error: unknown) => string)>>;

function lengthOf(error: unknown): number | null {
  if (typeof error === 'object' && error !== null && 'requiredLength' in error) {
    const n = error.requiredLength;
    return typeof n === 'number' ? n : null;
  }
  return null;
}

/**
 * Turns the first validation error into a sentence for people. Messages say what to do,
 * not what went wrong ("Enter an email address" rather than "Invalid").
 */
export function describeFirstError(
  errors: ValidationErrors | null,
  label: string,
  overrides: ErrorMessages = {},
): string | null {
  if (!errors) return null;
  const [key] = Object.keys(errors);
  if (key === undefined) return null;
  const value: unknown = errors[key];

  const custom = overrides[key];
  if (typeof custom === 'function') return custom(value);
  if (typeof custom === 'string') return custom;

  switch (key) {
    case 'required':
      return `Enter ${label.toLowerCase()}`;
    case 'email':
      return 'Enter an email address in the format name@company.com';
    case 'minlength': {
      const n = lengthOf(value);
      return n === null ? 'Too short' : `Use at least ${n} characters`;
    }
    case 'maxlength': {
      const n = lengthOf(value);
      return n === null ? 'Too long' : `Use ${n} characters or fewer`;
    }
    case 'pattern':
      return `Check the format of ${label.toLowerCase()}`;
    default:
      return typeof value === 'string' ? value : `Check ${label.toLowerCase()}`;
  }
}
