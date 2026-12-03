import { computed, signal } from '@angular/core';
import { type Permission, ROLE_PERMISSIONS, type Role } from '@resolve/shared';

export const TEST_WORKSPACE_ID = '01JTESTWORKSPACE0000000000';
export const TEST_USER_ID = '01JTESTUSER000000000000000';

/**
 * A stand-in for AuthService in component unit tests (provide it with `useValue`): one signed-in
 * user in one workspace with the given role. Only what the pages read is implemented.
 */
export function fakeAuth(initialRole: Role = 'owner') {
  const role = signal<Role>(initialRole);
  const user = signal({
    id: TEST_USER_ID,
    email: 'owner@example.com',
    displayName: 'Avery Owner',
    emailVerified: true,
  });
  const activeWorkspace = computed(() => ({
    id: TEST_WORKSPACE_ID,
    name: 'Northwind Support',
    slug: 'northwind',
    role: role(),
  }));
  return {
    role,
    user,
    activeWorkspace,
    emailVerified: computed(() => user().emailVerified),
    can: (p: Permission) => ROLE_PERMISSIONS[role()].has(p),
    accountDeleted: () => Promise.resolve(),
    loadMe: () => Promise.resolve({ workspaces: [] }),
  };
}
