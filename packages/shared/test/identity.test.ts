import { describe, expect, it } from 'vitest';
import {
  apiErrorSchema,
  canRemoveMember,
  createApiKeyRequestSchema,
  emailSchema,
  isCommonPassword,
  labelSchema,
  newPasswordSchema,
  ROLES,
  signupRequestSchema,
  slugSchema,
  updateWorkspaceRequestSchema,
} from '../src/index.js';

describe('emailSchema', () => {
  it('canonicalises: trim, NFC, lower-case; accents stay significant', () => {
    expect(emailSchema.parse('  José@Example.COM ')).toBe('josé@example.com');
    expect(emailSchema.parse('josé@example.com')).toBe('josé@example.com');
    expect(emailSchema.parse('jose@example.com')).not.toBe(emailSchema.parse('josé@example.com'));
    for (const bad of ['', 'nope', 'a@', '@b.com', `${'a'.repeat(250)}@b.com`]) {
      expect(emailSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe('password policy', () => {
  it('enforces length bounds and rejects common or single-character passwords', () => {
    expect(newPasswordSchema.safeParse('correct horse battery').success).toBe(true);
    expect(newPasswordSchema.safeParse('short').success).toBe(false);
    expect(newPasswordSchema.safeParse('x'.repeat(129)).success).toBe(false);
    expect(isCommonPassword('Password123')).toBe(true);
    expect(isCommonPassword('zzzzzzzzzzzz')).toBe(true);
    expect(isCommonPassword('a sensible passphrase')).toBe(false);
  });
});

describe('labels and slugs', () => {
  it('rejects control and bidi-override characters in names', () => {
    const s = labelSchema(20);
    expect(s.parse('  Asha  ')).toBe('Asha');
    expect(s.safeParse('evil‮exe').success).toBe(false);
    expect(s.safeParse('line\nbreak').success).toBe(false);
    expect(s.safeParse('   ').success).toBe(false);
  });

  it('slugs are 3-48 lower-case letters, digits and single hyphens', () => {
    expect(slugSchema.parse('Acme-Support')).toBe('acme-support');
    for (const bad of ['ab', '-abc', 'abc-', 'a--b', 'a b c', 'x'.repeat(49)]) {
      expect(slugSchema.safeParse(bad).success).toBe(false);
    }
  });
});

describe('request schemas', () => {
  it('strip unknown fields such as workspaceId', () => {
    const parsed = signupRequestSchema.parse({
      email: 'a@example.com',
      password: 'a long passphrase',
      displayName: 'A',
      workspaceName: 'W',
      workspaceId: '01JDZ0000000000000000000AA',
      role: 'owner',
    });
    expect(parsed).not.toHaveProperty('workspaceId');
    expect(parsed).not.toHaveProperty('role');
  });

  it('workspace update needs at least one field; API key scopes must be grantable and unique', () => {
    expect(updateWorkspaceRequestSchema.safeParse({}).success).toBe(false);
    expect(
      createApiKeyRequestSchema.safeParse({ name: 'k', scopes: ['members.invite'] }).success,
    ).toBe(false);
    expect(
      createApiKeyRequestSchema.safeParse({ name: 'k', scopes: ['kb.read', 'kb.read'] }).success,
    ).toBe(false);
    expect(createApiKeyRequestSchema.safeParse({ name: 'k', scopes: ['kb.read'] }).success).toBe(
      true,
    );
  });

  it('the error envelope accepts an optional reason', () => {
    expect(
      apiErrorSchema.parse({ error: { code: 'CONFLICT', message: 'm', reason: 'LAST_OWNER' } })
        .error.reason,
    ).toBe('LAST_OWNER');
    expect(
      apiErrorSchema.safeParse({ error: { code: 'CONFLICT', message: 'm', reason: 'NOPE' } })
        .success,
    ).toBe(false);
  });
});

describe('canRemoveMember', () => {
  it('owners remove anyone; admins only agents and viewers; others nobody', () => {
    const table: Record<string, string[]> = {
      owner: ['owner', 'admin', 'agent', 'viewer'],
      admin: ['agent', 'viewer'],
      agent: [],
      viewer: [],
    };
    for (const actor of ROLES) {
      for (const target of ROLES) {
        expect(canRemoveMember(actor, target), `${actor} -> ${target}`).toBe(
          table[actor]?.includes(target),
        );
      }
    }
    expect(canRemoveMember('superuser', 'viewer')).toBe(false);
  });
});
