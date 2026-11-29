import { safeReturnUrl } from './guards';

describe('safeReturnUrl', () => {
  it('keeps in-app paths and rejects open redirects', () => {
    expect(safeReturnUrl('/settings/members')).toBe('/settings/members');
    expect(safeReturnUrl('https://evil.example')).toBe('/inbox');
    expect(safeReturnUrl('//evil.example/x')).toBe('/inbox');
    expect(safeReturnUrl('/\\evil.example')).toBe('/inbox');
    expect(safeReturnUrl(null)).toBe('/inbox');
    expect(safeReturnUrl('/auth/login')).toBe('/inbox');
  });
});
