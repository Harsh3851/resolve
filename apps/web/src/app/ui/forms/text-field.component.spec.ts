import { ChangeDetectionStrategy, Component } from '@angular/core';
import { type ComponentFixture, TestBed } from '@angular/core/testing';
import { FormControl, FormGroup, ReactiveFormsModule } from '@angular/forms';
import { provideNoopAnimations } from '@angular/platform-browser/animations';
import { SelectComponent } from './select.component';
import { TextFieldComponent } from './text-field.component';
import { TextareaComponent } from './textarea.component';
import { email, maxLength, required } from './validators';

@Component({
  imports: [ReactiveFormsModule, TextFieldComponent, TextareaComponent, SelectComponent],
  template: `
    <form [formGroup]="form">
      <rs-text-field
        formControlName="email"
        label="Work email"
        type="email"
        hint="We never share it."
      />
      <rs-text-field formControlName="password" label="Password" type="password" />
      <rs-textarea formControlName="note" label="Note" [maxLength]="20" />
      <rs-select
        formControlName="priority"
        label="Priority"
        placeholder="Choose"
        [options]="options"
      />
    </form>
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
class HostComponent {
  readonly form = new FormGroup({
    email: new FormControl('', { nonNullable: true, validators: [required, email] }),
    password: new FormControl('', { nonNullable: true }),
    note: new FormControl('', { nonNullable: true, validators: [maxLength(20)] }),
    priority: new FormControl('', { nonNullable: true, validators: [required] }),
  });
  readonly options = [
    { value: 'high', label: 'High' },
    { value: 'low', label: 'Low' },
  ];
}

describe('Form controls', () => {
  let fixture: ComponentFixture<HostComponent>;
  let el: HTMLElement;

  beforeEach(() => {
    TestBed.configureTestingModule({
      imports: [HostComponent],
      providers: [provideNoopAnimations()],
    });
    fixture = TestBed.createComponent(HostComponent);
    fixture.detectChanges();
    el = fixture.nativeElement as HTMLElement;
  });

  function q(selector: string): HTMLElement {
    const found = el.querySelector<HTMLElement>(selector);
    if (!found) throw new Error(`missing ${selector}`);
    return found;
  }
  const emailInput = (): HTMLInputElement => q('input[type="email"]') as HTMLInputElement;

  it('labels the input, marks it required and links the hint', () => {
    const input = emailInput();
    const label = el.querySelector(`label[for="${input.id}"]`);
    expect(label?.textContent).toContain('Work email');
    expect(input.getAttribute('aria-required')).toBe('true');
    const hintId = input.getAttribute('aria-describedby') ?? '';
    expect(el.querySelector(`#${hintId}`)?.textContent).toContain('We never share it.');
  });

  it('writes typed values to the form control', () => {
    const input = emailInput();
    input.value = 'agent@acme.test';
    input.dispatchEvent(new Event('input'));
    expect(fixture.componentInstance.form.controls.email.value).toBe('agent@acme.test');
  });

  it('shows errors only after touch, with aria-invalid and an error description', () => {
    const input = emailInput();
    expect(input.getAttribute('aria-invalid')).toBeNull();
    input.dispatchEvent(new Event('blur'));
    fixture.detectChanges();
    expect(input.getAttribute('aria-invalid')).toBe('true');
    const [errorId = '', hintId = ''] = (input.getAttribute('aria-describedby') ?? '').split(' ');
    expect(el.querySelector(`#${errorId}`)?.textContent).toContain('Enter work email');
    expect(el.querySelector(`#${hintId}`)?.textContent).toContain('We never share it.');

    input.value = 'not-an-email';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(el.querySelector(`#${errorId}`)?.textContent).toContain('name@company.com');
  });

  it('reflects programmatic values, disabled state and markAllAsTouched', () => {
    const form = fixture.componentInstance.form;
    form.controls.email.setValue('x@y.z');
    form.controls.email.disable();
    fixture.detectChanges();
    expect(emailInput().value).toBe('x@y.z');
    expect(emailInput().disabled).toBeTrue();

    form.markAllAsTouched();
    fixture.detectChanges();
    const select = q('select') as HTMLSelectElement;
    expect(select.getAttribute('aria-invalid')).toBe('true');
  });

  it('toggles password visibility with an accessible button', () => {
    const input = q('input[type="password"]') as HTMLInputElement;
    const toggle = q('button[aria-label="Show password"]') as HTMLButtonElement;
    expect(input.type).toBe('password');
    toggle.click();
    fixture.detectChanges();
    expect(input.type).toBe('text');
    expect(toggle.getAttribute('aria-label')).toBe('Show password');
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
  });

  it('updates the select and textarea counter', () => {
    const select = q('select') as HTMLSelectElement;
    select.value = 'low';
    select.dispatchEvent(new Event('change'));
    expect(fixture.componentInstance.form.controls.priority.value).toBe('low');

    const textarea = q('textarea') as HTMLTextAreaElement;
    textarea.value = 'hello';
    textarea.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(el.querySelector('.rs-field__counter')?.textContent).toContain('5 / 20');
  });
});
