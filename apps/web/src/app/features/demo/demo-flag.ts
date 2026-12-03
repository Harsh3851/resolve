/**
 * The live demo (`POST /api/v1/demo/sessions`, packages/shared/src/api/demo.ts) is open since
 * 03-12-2026, after the demo security re-check (D-1..D-3 fixed and reviewed). On: the landing page
 * shows the demo CTA. If the API answers 404 (DEMO_ENABLED=false on the server), /demo explains
 * the demo is not open, so the server switch alone can close it. Set this to false to also hide
 * the CTA; `localStorage['rs.flags.demo'] = '1'` then turns it on in one browser (local work, e2e).
 */
export const DEMO_ENABLED_BY_DEFAULT = true as boolean;

export const DEMO_FLAG_KEY = 'rs.flags.demo';

export function demoEnabled(): boolean {
  if (DEMO_ENABLED_BY_DEFAULT) return true;
  try {
    return localStorage.getItem(DEMO_FLAG_KEY) === '1';
  } catch {
    return false;
  }
}
