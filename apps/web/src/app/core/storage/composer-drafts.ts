/** sessionStorage prefix of the reply/note composer drafts (features/tickets/reply-composer). */
export const DRAFT_PREFIX = 'rs.draft.';

/**
 * Removes every saved composer draft. Called on sign-out and on a workspace switch, so text
 * written in one session or workspace never shows up in another (Phase 3 web final check).
 */
export function clearComposerDrafts(): void {
  try {
    const storage = globalThis.sessionStorage;
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key?.startsWith(DRAFT_PREFIX)) keys.push(key);
    }
    for (const key of keys) storage.removeItem(key);
  } catch {
    // Storage blocked: nothing was saved there either.
  }
}
