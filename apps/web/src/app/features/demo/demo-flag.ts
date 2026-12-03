/**
 * The live demo (`POST /api/v1/demo/sessions`, packages/shared/src/api/demo.ts) is built; the
 * web flag stays off until the release security re-check says GO. Off: the landing page shows
 * no demo CTA (Sign up and Sign in instead), and /demo, if opened directly, explains the demo
 * is not open yet (as it also does when the API answers 404, i.e. DEMO_ENABLED is off
 * server-side). `localStorage['rs.flags.demo'] = '1'` turns it on in one browser (local work,
 * e2e).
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
