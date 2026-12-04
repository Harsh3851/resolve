import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { NonNullableFormBuilder, ReactiveFormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { toAppError } from '../../core/api/app-error';
import { AuthService } from '../../core/identity/auth.service';
import { WorkspaceApi } from '../../core/identity/workspace-api';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { TextFieldComponent } from '../../ui/forms/text-field.component';
import { applyServerErrors } from '../../ui/forms/server-errors';
import { maxLength, pattern, required } from '../../ui/forms/validators';
import { PageHeaderComponent } from '../../ui/page-header/page-header.component';
import { ToastService } from '../../ui/toast/toast.service';

const SLUG = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){2,47}$/;

@Component({
  selector: 'rs-create-workspace-page',
  imports: [
    ReactiveFormsModule,
    RouterLink,
    ButtonDirective,
    CalloutComponent,
    PageHeaderComponent,
    TextFieldComponent,
  ],
  template: `
    <div class="rs-page narrow">
      <rs-page-header
        heading="Create a workspace"
        description="A workspace holds one team's inbox, knowledge and settings. You become its owner."
      />
      @if (blockedUnverified()) {
        <rs-callout
          class="notice"
          tone="warning"
          heading="Confirm your email first"
          data-testid="create-unverified"
        >
          Creating another workspace needs a confirmed email address.
          <a rsCalloutActions rsButton size="sm" variant="secondary" routerLink="/settings/account"
            >Confirm email</a
          >
        </rs-callout>
      }
      @if (noWorkspaces()) {
        <rs-callout class="notice" tone="info" data-testid="no-workspace">
          You are not a member of any workspace right now. Create one to continue, or open your
          account to change your password, sign out or delete the account.
          <a
            rsCalloutActions
            rsButton
            size="sm"
            variant="secondary"
            routerLink="/settings/account"
            data-testid="no-workspace-account"
            >Account and security</a
          >
        </rs-callout>
      }
      <form class="card" [formGroup]="form" (ngSubmit)="create()" novalidate>
        <rs-text-field formControlName="name" label="Workspace name" placeholder="Acme Support" />
        <rs-text-field
          formControlName="slug"
          label="Workspace URL name"
          [optional]="true"
          hint="3 to 48 lower-case letters, digits and hyphens. Leave empty to generate one from the name."
          [errorMessages]="{
            pattern: 'Use 3 to 48 lower-case letters, digits and single hyphens.',
          }"
        />
        @if (formError(); as message) {
          <rs-callout tone="danger" [live]="true">{{ message }}</rs-callout>
        }
        <div class="actions">
          <button
            type="submit"
            rsButton
            variant="primary"
            [loading]="saving()"
            [disabled]="blockedUnverified()"
          >
            Create workspace
          </button>
          @if (!noWorkspaces()) {
            <a rsButton variant="ghost" routerLink="/inbox">Cancel</a>
          }
        </div>
      </form>
    </div>
  `,
  styles: `
    .narrow {
      max-width: 40rem;
    }
    .notice {
      display: block;
      margin-bottom: var(--rs-space-4);
    }
    .card {
      display: grid;
      gap: var(--rs-space-4);
      padding: var(--rs-space-5);
      border: 1px solid var(--rs-border);
      border-radius: var(--rs-radius-lg);
      background: var(--rs-surface-raised);
    }
    .actions {
      display: flex;
      gap: var(--rs-space-2);
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CreateWorkspacePageComponent {
  private readonly auth = inject(AuthService);
  private readonly api = inject(WorkspaceApi);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);

  protected readonly noWorkspaces = computed(() => this.auth.workspaces().length === 0);
  /** A second workspace needs a confirmed email (the API answers 403 EMAIL_NOT_VERIFIED). */
  protected readonly blockedUnverified = computed(
    () => !this.noWorkspaces() && !this.auth.emailVerified(),
  );
  protected readonly saving = signal(false);
  protected readonly formError = signal<string | null>(null);
  protected readonly form = inject(NonNullableFormBuilder).group({
    name: ['', [required, maxLength(100)]],
    slug: ['', [pattern(SLUG)]],
  });

  protected async create(): Promise<void> {
    this.formError.set(null);
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }
    this.saving.set(true);
    try {
      const { name, slug } = this.form.getRawValue();
      const created = await firstValueFrom(
        this.api.create({ name, ...(slug.trim() ? { slug: slug.trim().toLowerCase() } : {}) }),
      );
      await this.auth.loadMe();
      await this.auth.switchWorkspace(created.workspace.id);
      this.toast.success(`${created.workspace.name} is ready`);
      await this.router.navigateByUrl('/inbox');
    } catch (err: unknown) {
      const error = toAppError(err);
      if (error.reason === 'SLUG_TAKEN') {
        this.form.controls.slug.setErrors({ server: error.message });
        this.form.controls.slug.markAsTouched();
      } else if (error.status === 409 && !error.reason) {
        this.formError.set(
          'You already own the maximum number of workspaces (10). Delete or transfer one first.',
        );
      } else {
        this.formError.set(applyServerErrors(this.form, error));
      }
    } finally {
      this.saving.set(false);
    }
  }
}
