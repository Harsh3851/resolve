import { describe, expect, it } from 'vitest';
import {
  canAssignRole,
  canChangeRole,
  hasPermission,
  PERMISSIONS,
  ROLE_PERMISSIONS,
  ROLES,
} from '../src/index.js';

describe('RBAC matrix', () => {
  it('is strictly hierarchical: each role holds every permission of the role below it', () => {
    const pairs = [
      ['owner', 'admin'],
      ['admin', 'agent'],
      ['agent', 'viewer'],
    ] as const;
    expect(pairs.flat().filter((r, i, a) => a.indexOf(r) === i)).toEqual([...ROLES]);
    for (const [hi, lo] of pairs) {
      const higher = ROLE_PERMISSIONS[hi];
      const lower = ROLE_PERMISSIONS[lo];
      for (const p of lower) expect(higher.has(p), `${hi} lacks ${p}`).toBe(true);
      expect(higher.size).toBeGreaterThan(lower.size);
    }
  });

  it('gives owner every permission', () => {
    expect(ROLE_PERMISSIONS.owner.size).toBe(PERMISSIONS.length);
  });

  it('denies destructive and configuration permissions to lower roles', () => {
    expect(hasPermission('admin', 'workspace.delete')).toBe(false);
    expect(hasPermission('admin', 'billing.manage')).toBe(false);
    expect(hasPermission('agent', 'webhooks.manage')).toBe(false);
    expect(hasPermission('agent', 'kb.write')).toBe(false);
    expect(hasPermission('viewer', 'messages.reply')).toBe(false);
    expect(hasPermission('viewer', 'drafts.approve')).toBe(false);
  });

  it('lets agents approve drafts and agent actions (human-in-the-loop)', () => {
    expect(hasPermission('agent', 'drafts.approve')).toBe(true);
    expect(hasPermission('agent', 'agentActions.approve')).toBe(true);
  });
});

describe('canAssignRole', () => {
  it('lets an owner assign any role, including owner', () => {
    for (const r of ROLES) expect(canAssignRole('owner', r)).toBe(true);
  });

  it('prevents privilege escalation by admins', () => {
    expect(canAssignRole('admin', 'owner')).toBe(false);
    expect(canAssignRole('admin', 'admin')).toBe(false);
    expect(canAssignRole('admin', 'agent')).toBe(true);
    expect(canAssignRole('admin', 'viewer')).toBe(true);
  });

  it('prevents agents and viewers from assigning any role', () => {
    for (const r of ROLES) {
      expect(canAssignRole('agent', r)).toBe(false);
      expect(canAssignRole('viewer', r)).toBe(false);
    }
  });
});

describe('canChangeRole', () => {
  it('prevents an admin from demoting an owner or another admin (M9)', () => {
    expect(canChangeRole('admin', 'owner', 'agent')).toBe(false);
    expect(canChangeRole('admin', 'owner', 'viewer')).toBe(false);
    expect(canChangeRole('admin', 'admin', 'agent')).toBe(false);
    expect(canChangeRole('admin', 'admin', 'viewer')).toBe(false);
  });

  it('prevents an admin from promoting anyone to admin or owner', () => {
    expect(canChangeRole('admin', 'agent', 'admin')).toBe(false);
    expect(canChangeRole('admin', 'viewer', 'owner')).toBe(false);
  });

  it('lets an admin move members between roles below admin', () => {
    expect(canChangeRole('admin', 'agent', 'viewer')).toBe(true);
    expect(canChangeRole('admin', 'viewer', 'agent')).toBe(true);
  });

  it('lets an owner change any role (last-owner rule lives in the service)', () => {
    for (const from of ROLES)
      for (const to of ROLES) expect(canChangeRole('owner', from, to)).toBe(true);
  });

  it('denies agents and viewers', () => {
    expect(canChangeRole('agent', 'viewer', 'viewer')).toBe(false);
    expect(canChangeRole('viewer', 'viewer', 'viewer')).toBe(false);
  });
});

describe('unknown roles (deny by default)', () => {
  it('returns false instead of throwing', () => {
    expect(hasPermission('superuser', 'tickets.read')).toBe(false);
    expect(hasPermission('', 'tickets.read')).toBe(false);
    expect(canAssignRole('owner', 'superuser')).toBe(false);
    expect(canAssignRole('superuser', 'viewer')).toBe(false);
    expect(canChangeRole('owner', 'superuser', 'viewer')).toBe(false);
    expect(canChangeRole('owner', 'viewer', '__proto__')).toBe(false);
  });
});
