import { provideHttpClient } from '@angular/common/http';
import { provideHttpClientTesting } from '@angular/common/http/testing';
import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { AuthService } from '../../core/identity/auth.service';
import { fakeAuth } from '../../testing/fake-auth';
import { CreateWorkspacePageComponent } from '../workspaces/create-workspace.page';
import { SettingsLayoutComponent } from './settings-layout.component';

/*
 * Settings for someone with no workspace (production QA finding F6): only the account page is
 * reachable, so the menu lists that page and the way to a new workspace, nothing that bounces.
 */
describe('SettingsLayoutComponent', () => {
  function render(workspaceCount: number): HTMLElement {
    const base = fakeAuth('owner');
    const workspaces = signal(
      Array.from({ length: workspaceCount }, (_, i) => ({
        id: `w${String(i)}`,
        name: 'Northwind Support',
        slug: 'northwind',
        role: 'owner',
      })),
    );
    TestBed.configureTestingModule({
      providers: [
        provideRouter([]),
        {
          provide: AuthService,
          useValue: {
            ...base,
            workspaces,
            ...(workspaceCount === 0 ? { activeWorkspace: () => null, can: () => false } : {}),
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(SettingsLayoutComponent);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  const labels = (el: HTMLElement): string[] =>
    Array.from(el.querySelectorAll('.subnav a.item')).map((a) => (a.textContent ?? '').trim());

  it('with a workspace lists the account pages and every workspace section', () => {
    const el = render(1);
    const all = labels(el);
    expect(all.slice(0, 2)).toEqual(['Account and security', 'Preferences']);
    expect(all).toContain('Members');
    expect(all).toContain('Leave or delete');
    expect(el.querySelector('[data-testid="settings-create-workspace"]')).toBeNull();
    expect(el.querySelector('.group[title]')?.textContent?.trim()).toBe('Northwind Support');
  });

  it('without a workspace lists only the account page and "Create a workspace"', () => {
    const el = render(0);
    expect(labels(el)).toEqual(['Account and security', 'Create a workspace']);
    const create = el.querySelector('[data-testid="settings-create-workspace"]');
    expect(create?.getAttribute('href')).toBe('/workspaces/new');
    // No workspace sections (each would bounce back to workspace creation).
    expect(el.querySelector('[data-settings]')).toBeNull();
  });
});

describe('CreateWorkspacePageComponent', () => {
  function render(workspaceCount: number): HTMLElement {
    const base = fakeAuth('owner');
    TestBed.configureTestingModule({
      providers: [
        provideHttpClient(),
        provideHttpClientTesting(),
        provideRouter([]),
        {
          provide: AuthService,
          useValue: { ...base, workspaces: () => Array.from({ length: workspaceCount }) },
        },
      ],
    });
    const fixture = TestBed.createComponent(CreateWorkspacePageComponent);
    fixture.detectChanges();
    return fixture.nativeElement as HTMLElement;
  }

  it('without a workspace links to the account page (delete the account, sign out)', () => {
    const el = render(0);
    const link = el.querySelector('[data-testid="no-workspace-account"]');
    expect(link?.getAttribute('href')).toBe('/settings/account');
    expect(link?.textContent?.trim()).toBe('Account and security');
    // Nowhere to cancel to.
    expect(el.textContent).not.toContain('Cancel');
  });

  it('with a workspace shows no such notice', () => {
    const el = render(1);
    expect(el.querySelector('[data-testid="no-workspace"]')).toBeNull();
    expect(el.textContent).toContain('Cancel');
  });
});
