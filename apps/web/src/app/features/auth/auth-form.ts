import { Directive, ElementRef, Injector, afterNextRender, inject, signal } from '@angular/core';
import { type FormGroup } from '@angular/forms';
import { type AppError, toAppError } from '../../core/api/app-error';
import { applyServerErrors } from '../../ui/forms/server-errors';

/**
 * Submit behaviour shared by the auth forms: client validation first (focus moves to the first
 * invalid field), one request at a time, server validation messages on the right fields and a
 * precise form-level error for everything else.
 */
@Directive()
export abstract class AuthFormBase {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  protected readonly pending = signal(false);
  protected readonly formError = signal<AppError | null>(null);
  protected readonly formErrorText = signal<string | null>(null);

  protected async attemptSubmit(form: FormGroup, action: () => Promise<void>): Promise<void> {
    if (this.pending()) return;
    this.formError.set(null);
    this.formErrorText.set(null);
    if (form.invalid) {
      form.markAllAsTouched();
      this.focusFirstInvalid();
      return;
    }
    this.pending.set(true);
    try {
      await action();
    } catch (err: unknown) {
      const error = toAppError(err);
      this.formError.set(error);
      this.formErrorText.set(applyServerErrors(form, error));
      this.focusFirstInvalid();
    } finally {
      this.pending.set(false);
    }
  }

  /** Moves focus to an element after the next render (e.g. the heading of a result state). */
  protected focusAfterRender(selector: string): void {
    afterNextRender(
      () => {
        this.host.nativeElement.querySelector<HTMLElement>(selector)?.focus();
      },
      { injector: this.injector },
    );
  }

  protected focusFirstInvalid(): void {
    afterNextRender(
      () => {
        this.host.nativeElement.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
      },
      { injector: this.injector },
    );
  }
}
