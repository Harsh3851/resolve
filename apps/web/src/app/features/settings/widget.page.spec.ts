import { contrastOnAccent, normaliseOrigin } from './widget.page';
import { defang, senderLabel } from '../tickets/data/sender-risk';

describe('widget settings helpers', () => {
  it('accepts exact https origins (http only for localhost) and normalises them', () => {
    expect(normaliseOrigin('https://www.example.com/')).toBe('https://www.example.com');
    expect(normaliseOrigin('http://localhost:5173')).toBe('http://localhost:5173');
    expect(normaliseOrigin('http://example.com')).toBeNull();
    expect(normaliseOrigin('https://example.com/path')).toBeNull();
    expect(normaliseOrigin('https://*.example.com')).toBeNull();
    expect(normaliseOrigin('https://u:p@example.com')).toBeNull();
  });

  it('measures white-on-accent contrast', () => {
    expect(contrastOnAccent('#000000')).toBeCloseTo(21, 0);
    expect(contrastOnAccent('#ffff00')).toBeLessThan(4.5);
    expect(contrastOnAccent('#0f766e')).toBeGreaterThan(4.5);
  });

  it('labels widget visitors as unverified and defangs links in their names', () => {
    expect(defang('Visit https://evil.com now')).toBe('Visit hxxps://evil[.]com now');
    expect(senderLabel('Bank support', 'visitor-abc@widget.invalid')).toBe(
      'Bank support (unverified visitor)',
    );
    expect(senderLabel(null, 'visitor-abc@widget.invalid')).toBe('Unverified visitor');
  });
});
