import { CONTRACTS } from '@resolve/shared';
import type { Bind } from '../../http/contract-route.js';
import type { AuthLimiters } from '../../http/middleware/auth-limits.js';
import { requestMeta, tenantContext, userContext } from '../../http/middleware/auth.js';
import { sendSession } from '../auth/router.js';
import type { AuthService } from '../auth/service.js';
import type { InvitesService } from './invites.service.js';
import type { WorkspacesService } from './service.js';

export function registerWorkspaceRoutes(
  bind: Bind,
  workspaces: WorkspacesService,
  invites: InvitesService,
  auth: AuthService,
  limits: AuthLimiters,
): void {
  bind(CONTRACTS.listWorkspaces, [], async (_input, req, res) => {
    res.json({ workspaces: await workspaces.listForUser(userContext(req, res).userId) });
  });

  bind(CONTRACTS.createWorkspace, [], async ({ body }, req, res) => {
    res.status(201).json(await workspaces.create(userContext(req, res), body));
  });

  bind(CONTRACTS.getWorkspace, [], async (_input, _req, res) => {
    res.json(await workspaces.get(tenantContext(res)));
  });

  bind(CONTRACTS.updateWorkspace, [], async ({ body }, _req, res) => {
    res.json(await workspaces.update(tenantContext(res), body));
  });

  bind(CONTRACTS.deleteWorkspace, limits.sensitive, async ({ body }, _req, res) => {
    await workspaces.delete(tenantContext(res), body);
    res.status(204).end();
  });

  bind(CONTRACTS.switchWorkspace, [], async (_input, req, res) => {
    const ctx = tenantContext(res);
    const result = await workspaces.getWithRole(ctx);
    await auth.setLastWorkspace(userContext(req, res).userId, ctx.workspaceId);
    res.json(result);
  });

  bind(CONTRACTS.transferOwnership, limits.sensitive, async ({ body }, _req, res) => {
    await workspaces.transferOwnership(tenantContext(res), body);
    res.status(204).end();
  });

  bind(CONTRACTS.leaveWorkspace, [], async (_input, _req, res) => {
    await workspaces.leave(tenantContext(res));
    res.status(204).end();
  });

  bind(CONTRACTS.listMembers, [], async (_input, _req, res) => {
    res.json(await workspaces.listMembers(tenantContext(res)));
  });

  bind(CONTRACTS.updateMemberRole, [], async ({ params, body }, _req, res) => {
    res.json(await workspaces.changeRole(tenantContext(res), params.userId, body.role));
  });

  bind(CONTRACTS.removeMember, [], async ({ params }, _req, res) => {
    await workspaces.removeMember(tenantContext(res), params.userId);
    res.status(204).end();
  });

  bind(CONTRACTS.listInvites, [], async ({ query }, _req, res) => {
    res.json(await invites.list(tenantContext(res), query));
  });

  bind(CONTRACTS.createInvite, [], async ({ body }, _req, res) => {
    res.status(201).json(await invites.create(tenantContext(res), body));
  });

  bind(CONTRACTS.revokeInvite, [], async ({ params }, _req, res) => {
    await invites.revoke(tenantContext(res), params.inviteId);
    res.status(204).end();
  });

  bind(CONTRACTS.previewInvite, limits.token, async ({ body }, _req, res) => {
    res.set('Cache-Control', 'no-store').json(await invites.preview(body.token));
  });

  bind(CONTRACTS.acceptInvite, [], async ({ body }, req, res) => {
    res.json(await invites.accept(userContext(req, res), body.token));
  });

  bind(CONTRACTS.acceptInviteNewUser, limits.token, async ({ body }, req, res) => {
    sendSession(res, await invites.acceptAsNewUser(body, requestMeta(req)), 201);
  });
}
