import {
  ChangeDetectionStrategy,
  Component,
  OnInit,
  computed,
  inject,
  signal,
} from '@angular/core';
import { NonNullableFormBuilder, ReactiveFormsModule } from '@angular/forms';
import { Router } from '@angular/router';
import { type Member, type Workspace } from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { toAppError } from '../../core/api/app-error';
import { AuthService } from '../../core/identity/auth.service';
import { ROLE_LABELS } from '../../core/identity/roles';
import { WorkspaceApi } from '../../core/identity/workspace-api';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { ConfirmService } from '../../ui/dialog/confirm.service';
import { SelectComponent, type SelectOption } from '../../ui/forms/select.component';
import { TextFieldComponent } from '../../ui/forms/text-field.component';
import { applyServerErrors } from '../../ui/forms/server-errors';
import { required } from '../../ui/forms/validators';
import { PageHeaderComponent } from '../../ui/page-header/page-header.component';
import { ToastService } from '../../ui/toast/toast.service';

@Component({
  selector: 'rs-danger-zone-page',
  imports: [
    ReactiveFormsModule,
    ButtonDirective,
    CalloutComponent,
    PageHeaderComponent,
    SelectComponent,
    TextFieldComponent,
  ],
  templateUrl: './danger-zone.page.html',
  styleUrls: ['./settings.shared.scss', './danger-zone.page.scss'],
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DangerZonePageComponent implements OnInit {
  protected readonly auth = inject(AuthService);
  private readonly api = inject(WorkspaceApi);
  private readonly confirm = inject(ConfirmService);
  private readonly toast = inject(ToastService);
  private readonly router = inject(Router);
  private readonly fb = inject(NonNullableFormBuilder);

  protected readonly workspace = signal<Workspace | null>(null);
  protected readonly members = signal<readonly Member[]>([]);
  protected readonly isOwner = computed(() => this.auth.role() === 'owner');
  protected readonly ownerCount = computed(
    () => this.members().filter((m) => m.role === 'owner').length,
  );
  protected readonly lastOwner = computed(() => this.isOwner() && this.ownerCount() <= 1);

  protected readonly transferOptions = computed<readonly SelectOption[]>(() =>
    this.members()
      .filter((m) => m.userId !== this.auth.user()?.id)
      .map((m) => ({
        value: m.userId,
        label: `${m.displayName} (${m.email}, ${ROLE_LABELS[m.role]})`,
      })),
  );

  protected readonly transferForm = this.fb.group({
    userId: ['', [required]],
    password: ['', [required]],
  });
  protected readonly deleteForm = this.fb.group({
    confirmSlug: ['', [required]],
    password: ['', [required]],
  });
  protected readonly transferError = signal<string | null>(null);
  protected readonly deleteError = signal<string | null>(null);
  protected readonly leaveError = signal<string | null>(null);
  protected readonly busy = signal<'transfer' | 'delete' | 'leave' | null>(null);

  ngOnInit(): void {
    void this.load();
  }

  private async load(): Promise<void> {
    const id = this.auth.activeWorkspace()?.id;
    if (!id) return;
    try {
      const [ws, list] = await Promise.all([
        firstValueFrom(this.api.get(id)),
        this.auth.can('members.read')
          ? firstValueFrom(this.api.members(id))
          : Promise.resolve({ members: [] }),
      ]);
      this.workspace.set(ws);
      this.members.set(list.members);
    } catch (err: unknown) {
      this.toast.error('Could not load workspace details', {
        description: toAppError(err).message,
      });
    }
  }

  protected async transfer(): Promise<void> {
    const ws = this.workspace();
    const form = this.transferForm;
    this.transferError.set(null);
    if (!ws) return;
    if (form.invalid) {
      form.markAllAsTouched();
      return;
    }
    const target = this.members().find((m) => m.userId === form.getRawValue().userId);
    const ok = await this.confirm.ask({
      title: `Transfer ownership to ${target?.displayName ?? 'this member'}?`,
      message:
        'They become an owner and you become an admin. Only an owner can make you owner again.',
      confirmLabel: 'Transfer ownership',
      tone: 'danger',
    });
    if (!ok) return;
    this.busy.set('transfer');
    try {
      await firstValueFrom(this.api.transferOwnership(ws.id, form.getRawValue()));
      await this.auth.loadMe();
      form.reset();
      this.toast.success('Ownership transferred', { description: 'You are now an admin.' });
      await this.load();
    } catch (err: unknown) {
      const error = toAppError(err);
      if (error.reason === 'INVALID_CREDENTIALS') {
        form.controls.password.setErrors({ server: 'The password is not correct.' });
      } else {
        this.transferError.set(applyServerErrors(form, error));
      }
    } finally {
      this.busy.set(null);
    }
  }

  protected async leave(): Promise<void> {
    const ws = this.auth.activeWorkspace();
    this.leaveError.set(null);
    if (!ws) return;
    const ok = await this.confirm.ask({
      title: `Leave ${ws.name}?`,
      message: 'You lose access immediately. An admin can invite you again.',
      confirmLabel: 'Leave workspace',
      tone: 'danger',
    });
    if (!ok) return;
    this.busy.set('leave');
    try {
      await firstValueFrom(this.api.leave(ws.id));
      await this.afterWorkspaceGone(`You left ${ws.name}`);
    } catch (err: unknown) {
      this.leaveError.set(toAppError(err).message);
    } finally {
      this.busy.set(null);
    }
  }

  protected async delete(): Promise<void> {
    const ws = this.workspace();
    const form = this.deleteForm;
    this.deleteError.set(null);
    if (!ws) return;
    if (form.invalid) {
      form.markAllAsTouched();
      return;
    }
    if (form.getRawValue().confirmSlug.trim() !== ws.slug) {
      form.controls.confirmSlug.setErrors({ server: `Type ${ws.slug} exactly to confirm.` });
      form.controls.confirmSlug.markAsTouched();
      return;
    }
    const ok = await this.confirm.ask({
      title: `Delete ${ws.name} for everyone?`,
      message:
        'Every member loses access now and all workspace data is purged. This cannot be undone.',
      confirmLabel: 'Delete workspace',
      tone: 'danger',
    });
    if (!ok) return;
    this.busy.set('delete');
    try {
      await firstValueFrom(this.api.delete(ws.id, form.getRawValue()));
      await this.afterWorkspaceGone(`${ws.name} was deleted`);
    } catch (err: unknown) {
      const error = toAppError(err);
      if (error.reason === 'INVALID_CREDENTIALS') {
        form.controls.password.setErrors({ server: 'The password is not correct.' });
      } else if (error.reason === 'CONFIRMATION_MISMATCH') {
        form.controls.confirmSlug.setErrors({ server: error.message });
      } else {
        this.deleteError.set(applyServerErrors(form, error));
      }
    } finally {
      this.busy.set(null);
    }
  }

  private async afterWorkspaceGone(message: string): Promise<void> {
    const me = await this.auth.loadMe();
    this.toast.success(message);
    const next = me.workspaces[0];
    if (next) {
      await this.auth.switchWorkspace(next.id);
      await this.router.navigateByUrl('/inbox');
    } else {
      await this.router.navigateByUrl('/workspaces/new');
    }
  }
}
