import { Injectable, inject } from '@angular/core';
import {
  type AcceptInviteNewUserRequest,
  type AuditLogQuery,
  type CreateApiKeyRequest,
  type CreateInviteRequest,
  type CreateWorkspaceRequest,
  type DeleteWorkspaceRequest,
  type Role,
  type TransferOwnershipRequest,
  type UpdateWorkspaceRequest,
  apiKeyListResponseSchema,
  auditLogResponseSchema,
  createApiKeyResponseSchema,
  inviteListResponseSchema,
  invitePreviewResponseSchema,
  inviteSchema,
  memberListResponseSchema,
  memberSchema,
  sessionResponseSchema,
  workspaceListResponseSchema,
  workspaceSchema,
  workspaceStorageSchema,
  workspaceWithRoleSchema,
} from '@resolve/shared';
import { type Observable } from 'rxjs';
import { ApiClient } from '../api/api-client';
import { endpoint } from './endpoints';

/** Typed calls for the workspace, member, invite, API key and audit contracts. */
@Injectable({ providedIn: 'root' })
export class WorkspaceApi {
  private readonly api = inject(ApiClient);

  list() {
    return this.api.get(endpoint('listWorkspaces'), workspaceListResponseSchema);
  }

  create(body: CreateWorkspaceRequest) {
    return this.api.post(endpoint('createWorkspace'), body, workspaceWithRoleSchema);
  }

  get(workspaceId: string) {
    return this.api.get(endpoint('getWorkspace', { workspaceId }), workspaceSchema);
  }

  update(workspaceId: string, body: UpdateWorkspaceRequest) {
    return this.api.patch(endpoint('updateWorkspace', { workspaceId }), body, workspaceSchema);
  }

  delete(workspaceId: string, body: DeleteWorkspaceRequest): Observable<void> {
    return this.api.send('delete', endpoint('deleteWorkspace', { workspaceId }), body);
  }

  /** Storage used against the allowances, and the platform state (owners and admins). */
  storage(workspaceId: string) {
    return this.api.get(endpoint('getWorkspaceStorage', { workspaceId }), workspaceStorageSchema);
  }

  switchTo(workspaceId: string) {
    return this.api.post(endpoint('switchWorkspace', { workspaceId }), {}, workspaceWithRoleSchema);
  }

  transferOwnership(workspaceId: string, body: TransferOwnershipRequest): Observable<void> {
    return this.api.send('post', endpoint('transferOwnership', { workspaceId }), body);
  }

  leave(workspaceId: string): Observable<void> {
    return this.api.send('post', endpoint('leaveWorkspace', { workspaceId }));
  }

  members(workspaceId: string) {
    return this.api.get(endpoint('listMembers', { workspaceId }), memberListResponseSchema);
  }

  updateRole(workspaceId: string, userId: string, role: Role) {
    return this.api.patch(
      endpoint('updateMemberRole', { workspaceId, userId }),
      { role },
      memberSchema,
    );
  }

  removeMember(workspaceId: string, userId: string): Observable<void> {
    return this.api.send('delete', endpoint('removeMember', { workspaceId, userId }));
  }

  /** Newest first, 50 per page; pass the previous page's `nextBefore` for the next one. */
  invites(workspaceId: string, before?: string) {
    return this.api.get(endpoint('listInvites', { workspaceId }), inviteListResponseSchema, {
      params: before ? { before } : {},
    });
  }

  createInvite(workspaceId: string, body: CreateInviteRequest) {
    return this.api.post(endpoint('createInvite', { workspaceId }), body, inviteSchema);
  }

  revokeInvite(workspaceId: string, inviteId: string): Observable<void> {
    return this.api.send('delete', endpoint('revokeInvite', { workspaceId, inviteId }));
  }

  previewInvite(token: string) {
    return this.api.post(endpoint('previewInvite'), { token }, invitePreviewResponseSchema);
  }

  acceptInvite(token: string) {
    return this.api.post(endpoint('acceptInvite'), { token }, workspaceWithRoleSchema);
  }

  acceptInviteNewUser(body: AcceptInviteNewUserRequest) {
    return this.api.post(endpoint('acceptInviteNewUser'), body, sessionResponseSchema);
  }

  /** Newest first, 50 per page; pass the previous page's `nextBefore` for the next one. */
  apiKeys(workspaceId: string, before?: string) {
    return this.api.get(endpoint('listApiKeys', { workspaceId }), apiKeyListResponseSchema, {
      params: before ? { before } : {},
    });
  }

  createApiKey(workspaceId: string, body: CreateApiKeyRequest) {
    return this.api.post(
      endpoint('createApiKey', { workspaceId }),
      body,
      createApiKeyResponseSchema,
    );
  }

  revokeApiKey(workspaceId: string, keyId: string): Observable<void> {
    return this.api.send('delete', endpoint('revokeApiKey', { workspaceId, keyId }));
  }

  auditLogs(workspaceId: string, query: Partial<AuditLogQuery>) {
    const params: Record<string, string | number> = {};
    if (query.before) params['before'] = query.before;
    if (query.limit) params['limit'] = query.limit;
    if (query.action) params['action'] = query.action;
    return this.api.get(endpoint('listAuditLogs', { workspaceId }), auditLogResponseSchema, {
      params,
    });
  }
}
