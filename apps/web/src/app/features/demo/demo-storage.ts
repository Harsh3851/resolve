/**
 * The demo workspace this browser opened, so the banner and tour survive a reload. Kept apart
 * from the API code: the shell reads it on every load and must stay small.
 */
export interface DemoSession {
  readonly workspaceId: string;
  readonly expiresAt: string;
}

const STORAGE_KEY = 'rs.demo';
export const TOUR_KEY = 'rs.demo.tour';

/** The demo workspace this browser opened (so the banner survives a reload). */
export function readDemoSession(): DemoSession | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<DemoSession>;
    return typeof parsed.workspaceId === 'string' && typeof parsed.expiresAt === 'string'
      ? { workspaceId: parsed.workspaceId, expiresAt: parsed.expiresAt }
      : null;
  } catch {
    return null;
  }
}

export function saveDemoSession(session: DemoSession): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(session));
    sessionStorage.setItem(TOUR_KEY, '0');
  } catch {
    // Without storage the banner only lasts until a reload.
  }
}

export function clearDemoSession(): void {
  try {
    localStorage.removeItem(STORAGE_KEY);
    sessionStorage.removeItem(TOUR_KEY);
  } catch {
    // Nothing stored.
  }
}
