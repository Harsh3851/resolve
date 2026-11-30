/**
 * The live demo needs the backend demo-session endpoint (proposed in PROGRESS "API asks":
 * POST /api/v1/demo/sessions). Until it ships the flag stays off: the landing CTA still leads
 * to /demo, which then explains that the demo is not available yet. For local work and e2e,
 * `localStorage['rs.flags.demo'] = '1'` turns it on in one browser.
 */
export const DEMO_ENABLED_BY_DEFAULT = false as boolean;

export const DEMO_FLAG_KEY = 'rs.flags.demo';

export function demoEnabled(): boolean {
  if (DEMO_ENABLED_BY_DEFAULT) return true;
  try {
    return localStorage.getItem(DEMO_FLAG_KEY) === '1';
  } catch {
    return false;
  }
}
