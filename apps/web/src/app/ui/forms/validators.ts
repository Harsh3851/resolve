import { type ValidatorFn, Validators } from '@angular/forms';

/*
 * Angular's built-in validators are static functions that never use `this`. They are
 * re-exported here once, so call sites stay lint-clean (unbound-method) and keep the exact
 * references that `AbstractControl.hasValidator` compares against.
 */
/* eslint-disable @typescript-eslint/unbound-method */
export const required: ValidatorFn = Validators.required;
export const email: ValidatorFn = Validators.email;
/* eslint-enable @typescript-eslint/unbound-method */

export const minLength = (n: number): ValidatorFn => Validators.minLength(n);
export const maxLength = (n: number): ValidatorFn => Validators.maxLength(n);
export const pattern = (re: RegExp): ValidatorFn => Validators.pattern(re);
