import { describe, expect, it } from 'vitest';
import {
  canAssignRole,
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
