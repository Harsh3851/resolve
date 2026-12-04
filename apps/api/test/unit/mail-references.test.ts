import { describe, expect, it } from 'vitest';
import { referencesWindow } from '../../src/modules/tickets/repository.js';

/*
 * The References header of an outbound mail holds at most 20 ids. Ids the customer quoted from
 * other threads must not push the conversation's own Message-IDs out of it (review of the
 * production QA fix F2, ADR-0020 "Threading").
 */

describe('referencesWindow: our own ids keep their place (review nit)', () => {
  const stored = new Set(['c1', 'o1', 'c2']);

  it('returns a short chain as it is', () => {
    expect(referencesWindow(['x1', 'c1', 'o1', 'c2'], stored)).toEqual(['x1', 'c1', 'o1', 'c2']);
  });

  it('drops the oldest quoted ids first, never the conversation itself', () => {
    const foreign = Array.from({ length: 30 }, (_, i) => `x${String(i)}`);
    const window = referencesWindow([...foreign, 'c1', 'o1', 'c2'], stored);
    expect(window).toHaveLength(20);
    expect(window.slice(-3)).toEqual(['c1', 'o1', 'c2']);
    expect(window.slice(0, 17)).toEqual(foreign.slice(-17));
    // Quoted ids after the stored ones are kept too, order unchanged.
    expect(referencesWindow(['c1', ...foreign, 'o1'], stored, 4)).toEqual([
      'c1',
      'x28',
      'x29',
      'o1',
    ]);
  });

  it('with more stored ids than fit, keeps the newest of them only', () => {
    const own = Array.from({ length: 25 }, (_, i) => `m${String(i)}`);
    expect(referencesWindow(['x0', ...own], new Set(own))).toEqual(own.slice(-20));
  });
});
