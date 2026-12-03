import {
  ChangeDetectionStrategy,
  Component,
  OnInit,
  computed,
  inject,
  signal,
} from '@angular/core';
import { NonNullableFormBuilder, ReactiveFormsModule } from '@angular/forms';
import { type Workspace } from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { type AppError, toAppError } from '../../core/api/app-error';
import { formatDate } from '../../core/format/date';
import { AuthService } from '../../core/identity/auth.service';
import { ROLE_LABELS } from '../../core/identity/roles';
import { WorkspaceApi } from '../../core/identity/workspace-api';
import { BadgeComponent } from '../../ui/badge/badge.component';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { ErrorStateComponent } from '../../ui/error-state/error-state.component';
import { TextFieldComponent } from '../../ui/forms/text-field.component';
import { applyServerErrors } from '../../ui/forms/server-errors';
import { maxLength, pattern, required } from '../../ui/forms/validators';
import { PageHeaderComponent } from '../../ui/page-header/page-header.component';
import { SkeletonComponent } from '../../ui/skeleton/skeleton.component';
import { ToastService } from '../../ui/toast/toast.service';
import { WorkspaceStorageComponent } from './workspace-storage.component';

const SLUG_PATTERN = /^[a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){2,47}$/;

@Component({
  selector: 'rs-workspace-general-page',
  imports: [
    ReactiveFormsModule,
    BadgeComponent,
    ButtonDirective,
    CalloutComponent,
    ErrorStateComponent,
    PageHeaderComponent,
    SkeletonComponent,
    TextFieldComponent,
    WorkspaceStorageComponent,
  ],
  template: `
    <rs-page-header
      heading="Workspace"
      description="The name and address everyone in this workspace sees."
    />
    @let ws = workspace();
    @if (loadError(); as error) {
      <rs-error-state [error]="error" heading="Could not load the workspace" (retry)="load()" />
    } @else if (ws) {
      <section class="section" aria-labelledby="ws-title">
        <div class="section-head">
          <div>
            <h2 id="ws-title">Profile</h2>
            <p>Created {{ formatDate(ws.createdAt) }} · {{ ws.plan }} plan</p>
          </div>
          <rs-badge tone="accent">Your role: {{ roleLabel() }}</rs-badge>
        </div>
        <form class="section-body" [formGroup]="form" (ngSubmit)="save()" novalidate>
          @if (!canEdit()) {
            <rs-callout class="below" tone="neutral" data-testid="read-only">
              Only owners and admins can change these settings.
            </rs-callout>
          }
          <div class="form-grid">
            <rs-text-field formControlName="name" label="Workspace name" />
            <rs-text-field
              formControlName="slug"
              label="Workspace URL name"
              hint="3 to 48 lower-case letters, digits and single hyphens. Used to confirm deletion."
              [errorMessages]="{
                pattern: 'Use 3 to 48 lower-case letters, digits and single hyphens.',
              }"
            />
          </div>
          @if (formError(); as message) {
            <rs-callout class="spaced" tone="danger" [live]="true">{{ message }}</rs-callout>
          }
          @if (canEdit()) {
            <div class="form-actions">
              <button
                type="submit"
                rsButton
                variant="primary"
                [loading]="saving()"
                [disabled]="form.pristine"
              >
                Save changes
              </button>
            </div>
          }
        </form>
      </section>
      @if (canEdit()) {
        <rs-workspace-storage [workspaceId]="ws.id" />
      }
    } @else {
      <div class="section state" aria-busy="true"><rs-skeleton [lines]="3" /></div>
    }
  `,
  styleUrl: './settings.shared.scss',
  styles: `
    .below {
      display: block;
      margin-bottom: var(--rs-space-4);
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class WorkspaceGeneralPageComponent implements OnInit {
  private readonly auth = inject(AuthService);
  private readonly api = inject(WorkspaceApi);
  private readonly toast = inject(ToastService);
  protected readonly formatDate = formatDate;

  protected readonly workspace = signal<Workspace | null>(null);
  protected readonly loadError = signal<AppError | null>(null);
  protected readonly saving = signal(false);
  protected readonly formError = signal<string | null>(null);
  protected readonly canEdit = computed(() => {
    this.auth.role();
    return this.auth.can('workspace.update');
  });
  protected readonly roleLabel = computed(() => {
    const role = this.auth.role();
    return role ? ROLE_LABELS[role] : '';
  });

  protected readonly form = inject(NonNullableFormBuilder).group({
    name: ['', [required, maxLength(100)]],
    slug: ['', [required, pattern(SLUG_PATTERN)]],
  });

  ngOnInit(): void {
    void this.load();
  }

  protected async load(): Promise<void> {
    const id = this.auth.activeWorkspace()?.id;
    if (!id) return;
    this.loadError.set(null);
    try {
      const ws = await firstValueFrom(this.api.get(id));
      this.workspace.set(ws);
      this.form.reset({ name: ws.name, slug: ws.slug });
      if (!this.canEdit()) this.form.disable();
    } catch (err: unknown) {
      this.loadError.set(toAppError(err));
    }
  }

  protected async save(): Promise<void> {
    const ws = this.workspace();
    if (!ws) return;
    this.formError.set(null);
    if (this.form.invalid) {
      this.form.markAllAsTouched();
      return;
    }
    const { name, slug } = this.form.getRawValue();
    const body = {
      ...(name.trim() !== ws.name ? { name } : {}),
      ...(slug.trim().toLowerCase() !== ws.slug ? { slug } : {}),
    };
    if (!body.name && !body.slug) return;
    this.saving.set(true);
    try {
      const updated = await firstValueFrom(this.api.update(ws.id, body));
      this.workspace.set(updated);
      this.form.reset({ name: updated.name, slug: updated.slug });
      await this.auth.loadMe();
      this.toast.success('Workspace updated');
    } catch (err: unknown) {
      const error = toAppError(err);
      if (error.reason === 'SLUG_TAKEN') {
        this.form.controls.slug.setErrors({ server: error.message });
        this.form.controls.slug.markAsTouched();
      } else {
        this.formError.set(applyServerErrors(this.form, error));
      }
    } finally {
      this.saving.set(false);
    }
  }
}
