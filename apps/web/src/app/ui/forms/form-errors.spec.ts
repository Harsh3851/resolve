import { describeFirstError } from './form-errors';

describe('describeFirstError', () => {
  it('returns null without errors', () => {
    expect(describeFirstError(null, 'Email')).toBeNull();
    expect(describeFirstError({}, 'Email')).toBeNull();
  });

  it('describes built-in validators as instructions', () => {
    expect(describeFirstError({ required: true }, 'Work email')).toBe('Enter work email');
    expect(describeFirstError({ email: true }, 'Email')).toContain('name@company.com');
    expect(
      describeFirstError({ minlength: { requiredLength: 10, actualLength: 3 } }, 'Password'),
    ).toBe('Use at least 10 characters');
    expect(
      describeFirstError({ maxlength: { requiredLength: 80, actualLength: 99 } }, 'Name'),
    ).toBe('Use 80 characters or fewer');
  });

  it('prefers overrides, including functions of the error value', () => {
    expect(describeFirstError({ required: true }, 'Email', { required: 'Email is needed' })).toBe(
      'Email is needed',
    );
    expect(
      describeFirstError({ taken: 'acme' }, 'Slug', { taken: (v) => `${String(v)} is taken` }),
    ).toBe('acme is taken');
  });
});
