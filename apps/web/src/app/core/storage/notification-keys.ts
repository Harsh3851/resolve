/** localStorage prefix of one member's notification state (features/notifications). */
export const notificationKeyPrefix = (userId: string): string => `rs.notifications.${userId}.`;

/**
 * Removes every notification key of `userId` from this browser: the "announced" marks of each
 * workspace and the alert preferences. Called on sign-out, so a shared browser keeps nothing of
 * the previous member's notification state.
 */
export function clearNotificationKeys(userId: string): void {
  try {
    const storage = globalThis.localStorage;
    const prefix = notificationKeyPrefix(userId);
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key?.startsWith(prefix)) keys.push(key);
    }
    for (const key of keys) storage.removeItem(key);
  } catch {
    // Storage blocked: nothing was saved there either.
  }
}
