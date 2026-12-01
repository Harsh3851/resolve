import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { FormControl } from '@angular/forms';
import { type User } from '@resolve/shared';
import { of, throwError } from 'rxjs';
import { HttpErrorResponse } from '@angular/common/http';
import { AuthApi } from '../../core/identity/auth-api';
import { AuthService } from '../../core/identity/auth.service';
import { ToastService } from '../../ui/toast/toast.service';
import { MembersDirectory } from '../tickets/data/members-directory';
import { ProfileNameFormComponent, displayNameRules } from './profile-name-form.component';

const user = (displayName: string): User => ({
  id: '01JDKZ6N0000000000000000AA',
  email: 'olivia@example.com',
  displayName,
  emailVerified: true,
  createdAt: '2026-11-30T10:00:00.000Z',
});

describe('displayNameRules', () => {
  const check = (value: string) => displayNameRules(new FormControl(value, { nonNullable: true }));

  it('accepts names in any script', () => {
    expect(check('Zoë Nakamura-Søren')).toBeNull();
    expect(check('हर्ष शुक्ला')).toBeNull();
    expect(check('李 2')).toBeNull();
  });

  it('refuses control and direction characters, and names without a letter or digit', () => {
    expect(check('Eve\u0007')).toEqual({ displayName: 'Remove control or direction characters' });
    expect(check('Eve‮nimda')).toEqual({
      displayName: 'Remove control or direction characters',
    });
    expect(check('​​')).toEqual({ displayName: 'Use at least one letter or digit' });
    expect(check('---')).toEqual({ displayName: 'Use at least one letter or digit' });
  });

  it('leaves the empty value to the required validator', () => {
    expect(check('   ')).toBeNull();
  });
});

describe('ProfileNameFormComponent', () => {
  function setup(updateProfile: jasmine.Spy) {
    const current = signal<User | null>(user('Olivia Owner'));
    const applied: User[] = [];
    const renamed: [string, string][] = [];
    const toasts: string[] = [];
    TestBed.configureTestingModule({
      providers: [
        {
          provide: AuthService,
          useValue: {
            user: current.asReadonly(),
            applyUser: (u: User) => {
              applied.push(u);
              current.set(u);
            },
          },
        },
        { provide: AuthApi, useValue: { updateProfile } },
        {
          provide: MembersDirectory,
          useValue: { rename: (id: string, name: string) => renamed.push([id, name]) },
        },
        { provide: ToastService, useValue: { success: (t: string) => toasts.push(t) } },
      ],
    });
    const fixture = TestBed.createComponent(ProfileNameFormComponent);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const input = (): HTMLInputElement => {
      const node = el.querySelector('input');
      if (!node) throw new Error('missing input');
      return node;
    };
    const submit = (): HTMLButtonElement => {
      const node = el.querySelector<HTMLButtonElement>('button[type="submit"]');
      if (!node) throw new Error('missing submit button');
      return node;
    };
    const type = (value: string) => {
      input().value = value;
      input().dispatchEvent(new Event('input'));
      fixture.detectChanges();
    };
    return { fixture, el, input, submit, type, applied, renamed, toasts };
  }

  it('starts with the current name and keeps Save disabled until it changes', () => {
    const { input, submit, type } = setup(jasmine.createSpy('updateProfile'));
    expect(input().value).toBe('Olivia Owner');
    expect(submit().disabled).toBeTrue();
    type('  Olivia Owner ');
    expect(submit().disabled).toBeTrue();
    type('Olivia O.');
    expect(submit().disabled).toBeFalse();
  });

  it('saves a trimmed name, updates the session and the members directory, and confirms', async () => {
    const spy = jasmine
      .createSpy('updateProfile')
      .and.callFake(() => of({ user: user('Olivia O.') }));
    const { fixture, el, submit, type, applied, renamed, toasts } = setup(spy);
    type('  Olivia O.  ');
    submit().click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(spy).toHaveBeenCalledOnceWith({ displayName: 'Olivia O.' });
    expect(applied[0]?.displayName).toBe('Olivia O.');
    expect(renamed).toEqual([[user('x').id, 'Olivia O.']]);
    expect(toasts).toEqual(['Name saved']);
    expect(el.querySelector('[data-testid="profile-name-saved"]')?.textContent).toContain(
      'Name saved',
    );
    expect(submit().disabled).toBeTrue();
  });

  it('shows a client error and never calls the API for an invalid name', () => {
    const spy = jasmine.createSpy('updateProfile');
    const { fixture, el, submit, type } = setup(spy);
    type('---');
    submit().click();
    fixture.detectChanges();
    expect(spy).not.toHaveBeenCalled();
    expect(el.textContent).toContain('Use at least one letter or digit');
  });

  it('puts a server validation message on the field', async () => {
    const spy = jasmine.createSpy('updateProfile').and.returnValue(
      throwError(
        () =>
          new HttpErrorResponse({
            status: 400,
            error: {
              error: {
                code: 'VALIDATION_FAILED',
                message: 'Request validation failed',
                requestId: 'req-1',
                details: [
                  { path: 'body.displayName', message: 'must not contain control characters' },
                ],
              },
            },
          }),
      ),
    );
    const { fixture, el, submit, type } = setup(spy);
    type('Olivia Two');
    submit().click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(el.textContent).toContain('Must not contain control characters.');
    expect(el.querySelector('[data-testid="profile-name-saved"]')).toBeNull();
  });
});
