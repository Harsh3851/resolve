import { parseDraft, stripCitationMarkers, uncitedCount } from './draft-text';

const cite = (n: number) => ({
  n,
  chunkId: `c${n}`,
  documentId: `d${n}`,
  title: `Doc ${n}`,
  anchor: null,
  snippet: 'snippet',
  similarity: 0.8,
  verified: false,
});

describe('draft text', () => {
  it('splits sentences, resolves [n] chips and marks unsupported sentences', () => {
    const body =
      'Hi Sam,\n\nRefunds take 5 business days after approval.[1] You can track it in Billing [2]. We also offer free upgrades to everyone this month.\n\nBest regards';
    const paragraphs = parseDraft(body, [cite(1)]);
    expect(paragraphs.length).toBe(3);
    const [first, second, third] = paragraphs[1]?.sentences ?? [];
    expect(first?.cited).toBeTrue();
    expect(first?.parts.at(-1)).toEqual({ kind: 'cite', n: 1, citation: cite(1) });
    // [2] has no source: shown as invalid, and the sentence counts as unsupported.
    expect(second?.parts.some((p) => p.kind === 'cite' && p.citation === null)).toBeTrue();
    expect(second?.cited).toBeFalse();
    expect(third?.cited).toBeFalse();
    expect(paragraphs[0]?.sentences[0]?.trivial).toBeTrue();
    expect(uncitedCount(paragraphs)).toBe(2);
  });

  it('strips markers the way the API does before sending', () => {
    expect(stripCitationMarkers('It takes 5 days [1]. Done.[2]')).toBe('It takes 5 days. Done.');
  });
});
