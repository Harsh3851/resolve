import { Directive, ElementRef, Injector, afterNextRender, inject, signal } from '@angular/core';
import { type AbstractControl } from '@angular/forms';

/**
 * Shared submit behaviour for the auth shells. Accounts arrive with Phase 2, so a valid
 * submission never pretends to succeed: it reports that sign-in is not connected yet and
 * sends nothing anywhere.
 */
@Directive()
export abstract class AuthFormBase {
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  private readonly injector = inject(Injector);
  /** True after a valid submit: shows the "not connected yet" notice. */
  protected readonly notConnected = signal(false);

  protected attemptSubmit(form: AbstractControl): void {
    if (form.invalid) {
      form.markAllAsTouched();
      this.notConnected.set(false);
      // Move focus to the first field that needs attention, once errors have rendered.
      afterNextRender(
        () => {
          this.host.nativeElement.querySelector<HTMLElement>('[aria-invalid="true"]')?.focus();
        },
        { injector: this.injector },
      );
      return;
    }
    this.notConnected.set(true);
  }
}
