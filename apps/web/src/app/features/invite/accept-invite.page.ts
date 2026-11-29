import { ChangeDetectionStrategy, Component, OnInit, inject, signal } from '@angular/core';
import { FormGroup, NonNullableFormBuilder, ReactiveFormsModule } from '@angular/forms';
import { Router, RouterLink } from '@angular/router';
import {
  type InvitePreviewResponse,
  PASSWORD_MAX_LENGTH,
  PASSWORD_MIN_LENGTH,
} from '@resolve/shared';
import { firstValueFrom } from 'rxjs';
import { type AppError, toAppError } from '../../core/api/app-error';
import { formatDate } from '../../core/format/date';
import { AuthService } from '../../core/identity/auth.service';
import { PendingInvite } from '../../core/identity/pending-invite';
import { ROLE_DESCRIPTIONS, ROLE_LABELS } from '../../core/identity/roles';
import { WorkspaceApi } from '../../core/identity/workspace-api';
import { ButtonDirective } from '../../ui/button/button.directive';
import { CalloutComponent } from '../../ui/callout/callout.component';
import { IconComponent } from '../../ui/icon/icon.component';
import { TextFieldComponent } from '../../ui/forms/text-field.component';
import { ToastService } from '../../ui/toast/toast.service';
import { notCommonPassword } from '../../ui/forms/password-validators';
import { maxLength, minLength, required } from '../../ui/forms/validators';
import { AuthFormBase } from '../auth/auth-form';
import { takeFragmentToken } from '../auth/fragment-token';

type State = 'loading' | 'ready' | 'invalid';

/**
 * /invite#token=...: shows what the invite is for, then lets an existing user accept it while
 * signed in with the invited address, or a new user create their account in one step.
 */
@Component({
  selector: 'rs-accept-invite-page',
  imports: [
    ReactiveFormsModule,
    RouterLink,
    ButtonDirective,
    CalloutComponent,
    IconComponent,
    TextFieldComponent,
  ],
  templateUrl: './accept-invite.page.html',
  styleUrl: '../auth/auth.shared.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class AcceptInvitePageComponent extends AuthFormBase implements OnInit {
  protected readonly auth = inject(AuthService);
  private readonly api = inject(WorkspaceApi);
  private readonly pendingInvite = inject(PendingInvite);
  private readonly router = inject(Router);
  private readonly token: string | null = takeFragmentToken() ?? this.pendingInvite.peek();

  protected readonly roleLabels = ROLE_LABELS;
  protected readonly roleDescriptions = ROLE_DESCRIPTIONS;
  protected readonly formatDate = formatDate;
  protected readonly passwordMin = PASSWORD_MIN_LENGTH;
  protected readonly state = signal<State>(this.token ? 'loading' : 'invalid');
  protected readonly preview = signal<InvitePreviewResponse | null>(null);
  protected readonly loadError = signal<AppError | null>(null);

  private readonly toast = inject(ToastService);
  /** Accepting while signed in has no fields. */
  private readonly acceptForm = new FormGroup({});
  protected readonly form = inject(NonNullableFormBuilder).group({
    displayName: ['', [required, maxLength(100)]],
    password: [
      '',
      [required, minLength(PASSWORD_MIN_LENGTH), maxLength(PASSWORD_MAX_LENGTH), notCommonPassword],
    ],
  });

  ngOnInit(): void {
    void this.init();
  }

  private async init(): Promise<void> {
    await this.auth.ensureRestored();
    if (!this.token) return;
    this.pendingInvite.hold(this.token);
    try {
      this.preview.set(await firstValueFrom(this.api.previewInvite(this.token)));
      this.state.set('ready');
    } catch (err: unknown) {
      this.loadError.set(toAppError(err));
      this.state.set('invalid');
      this.pendingInvite.clear();
    }
  }

  protected signedInAsInvitee(): boolean {
    const user = this.auth.user();
    const invite = this.preview();
    return !!user && !!invite && user.email.toLowerCase() === invite.email.toLowerCase();
  }

  protected async signInFirst(): Promise<void> {
    await this.router.navigate(['/auth/login'], { queryParams: { returnUrl: '/invite' } });
  }

  protected async switchAccount(): Promise<void> {
    if (this.token) this.pendingInvite.hold(this.token);
    await this.auth.logout('/invite');
  }

  protected accept(): Promise<void> {
    const token = this.token;
    if (!token) return Promise.resolve();
    return this.attemptSubmit(this.acceptForm, async () => {
      const joined = await firstValueFrom(this.api.acceptInvite(token));
      this.pendingInvite.clear();
      await this.auth.loadMe();
      await this.auth.switchWorkspace(joined.workspace.id);
      this.toast.success(`You joined ${joined.workspace.name}`);
      await this.router.navigate(['/inbox']);
    });
  }

  protected createAccount(): Promise<void> {
    const token = this.token;
    if (!token) return Promise.resolve();
    return this.attemptSubmit(this.form, async () => {
      const session = await firstValueFrom(
        this.api.acceptInviteNewUser({ token, ...this.form.getRawValue() }),
      );
      this.pendingInvite.clear();
      await this.auth.startSession(session);
      this.toast.success(`Welcome to ${this.preview()?.workspaceName ?? 'Resolve'}`);
      await this.router.navigate(['/inbox']);
    });
  }
}
