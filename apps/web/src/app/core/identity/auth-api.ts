import { Injectable, inject } from '@angular/core';
import {
  type ChangePasswordRequest,
  type DeleteAccountRequest,
  type LoginRequest,
  type ResetPasswordRequest,
  type SignupRequest,
  type UpdateProfileRequest,
  acceptedResponseSchema,
  meResponseSchema,
  sessionListResponseSchema,
  sessionResponseSchema,
  updateProfileResponseSchema,
} from '@resolve/shared';
import { type Observable } from 'rxjs';
import { ApiClient } from '../api/api-client';
import { endpoint } from './endpoints';

/** Typed calls for the `auth` contracts. Responses are parsed with the shared schemas. */
@Injectable({ providedIn: 'root' })
export class AuthApi {
  private readonly api = inject(ApiClient);

  signup(body: SignupRequest) {
    return this.api.post(endpoint('signup'), body, acceptedResponseSchema);
  }

  login(body: LoginRequest) {
    return this.api.post(endpoint('login'), body, sessionResponseSchema);
  }

  refresh() {
    return this.api.post(endpoint('refresh'), {}, sessionResponseSchema);
  }

  logout(): Observable<void> {
    return this.api.send('post', endpoint('logout'));
  }

  logoutAll(): Observable<void> {
    return this.api.send('post', endpoint('logoutAll'));
  }

  me() {
    return this.api.get(endpoint('me'), meResponseSchema);
  }

  /** Changes the caller's display name. */
  updateProfile(body: UpdateProfileRequest) {
    return this.api.patch(endpoint('updateMe'), body, updateProfileResponseSchema);
  }

  verifyEmail(token: string): Observable<void> {
    return this.api.send('post', endpoint('verifyEmail'), { token });
  }

  resendVerification() {
    return this.api.post(endpoint('resendVerification'), {}, acceptedResponseSchema);
  }

  forgotPassword(email: string) {
    return this.api.post(endpoint('forgotPassword'), { email }, acceptedResponseSchema);
  }

  resetPassword(body: ResetPasswordRequest): Observable<void> {
    return this.api.send('post', endpoint('resetPassword'), body);
  }

  changePassword(body: ChangePasswordRequest): Observable<void> {
    return this.api.send('post', endpoint('changePassword'), body);
  }

  /** Deletes the caller's account (typed email + password); 409 LAST_OWNER, 403 wrong password. */
  deleteAccount(body: DeleteAccountRequest): Observable<void> {
    return this.api.send('delete', endpoint('deleteAccount'), body);
  }

  listSessions() {
    return this.api.get(endpoint('listSessions'), sessionListResponseSchema);
  }

  revokeSession(sessionId: string): Observable<void> {
    return this.api.send('delete', endpoint('revokeSession', { sessionId }));
  }
}
