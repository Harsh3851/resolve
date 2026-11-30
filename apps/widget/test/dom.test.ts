import { describe, expect, it } from 'vitest';
import { contrastRatio, h, renderText, textOn } from '../src/dom.js';
import { fakeDoc, fakeNode, inventory } from './fake-dom.js';

describe('dom helpers', () => {
  it('h never sets event-handler or style attributes from strings', () => {
    expect(() => h(fakeDoc, 'div', { attrs: { onclick: 'alert(1)' } })).toThrow();
    expect(() => h(fakeDoc, 'div', { attrs: { OnLoad: 'x' } })).toThrow();
    expect(() => h(fakeDoc, 'div', { attrs: { style: 'color:red' } })).toThrow();
    const ok = h(fakeDoc, 'div', { attrs: { role: 'log' } }, 'text <b>');
    expect((ok as unknown as { attrs: Record<string, string> }).attrs).toEqual({ role: 'log' });
  });

  it('renders visitor text as text nodes with line breaks only', () => {
    const root = fakeNode('el', 'div');
    renderText(fakeDoc, root as unknown as Node, 'hi <img src=x onerror=1>\nbye');
    const inv = inventory(root);
    expect([...inv.tags]).toEqual(['br']);
    expect(inv.text).toBe('hi <img src=x onerror=1>bye');
  });

  it('picks the readable text colour for the accent (WCAG contrast)', () => {
    expect(textOn('#2563eb')).toBe('#ffffff');
    expect(textOn('#fde047')).toBe('#111111');
    for (const accent of ['#000000', '#ffffff', '#ff0000', '#00ff00', '#0000ff', '#0f766e']) {
      expect(contrastRatio(accent, textOn(accent))).toBeGreaterThanOrEqual(4.5);
    }
    // Mid greys cannot reach 4.5:1 with either colour; the better one is still chosen.
    const grey = '#777777';
    const other = textOn(grey) === '#ffffff' ? '#111111' : '#ffffff';
    expect(contrastRatio(grey, textOn(grey))).toBeGreaterThanOrEqual(contrastRatio(grey, other));
  });
});
