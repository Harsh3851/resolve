import { AI_ANSWERS_BLOCKERS, DEFAULT_SENSITIVE_TOPICS } from '@resolve/shared';
import {
  BLOCKER_COPY,
  blockerCopies,
  canAddTopic,
  hoursProblem,
  normaliseKeyword,
  topicIdFor,
} from './widget-ai-answers';

describe('AI answers settings rules', () => {
  it('has copy for every blocker; operator and provider are not fixable by the workspace', () => {
    for (const b of AI_ANSWERS_BLOCKERS) expect(BLOCKER_COPY[b].text.length).toBeGreaterThan(10);
    expect(BLOCKER_COPY.operator.link).toBeNull();
    expect(BLOCKER_COPY.operator.text).toContain('not available on this deployment');
    expect(BLOCKER_COPY.no_provider.link).toBeNull();
    expect(BLOCKER_COPY.ai_disabled.link?.route).toBe('/settings/ai');
    expect(BLOCKER_COPY.consent_outdated.link?.route).toBe('/settings/ai');
    expect(BLOCKER_COPY.pii_redaction_off.link?.route).toBe('/settings/ai');
    expect(BLOCKER_COPY.widget_disabled.link?.fragment).toBe('w-status');
    expect(
      blockerCopies(['widget_disabled', 'operator']).map((c) => c.link?.route ?? null),
    ).toEqual(['/settings/widget', null]);
  });

  it('derives unique topic ids that pass the API pattern', () => {
    const taken = DEFAULT_SENSITIVE_TOPICS.map((t) => t.id);
    expect(topicIdFor('Warranty claims', taken)).toBe('warranty_claims');
    expect(topicIdFor('Legal', taken)).toBe('legal_2');
    expect(topicIdFor('!', taken)).toBe('topic');
    expect(topicIdFor('Réclamation forte', [])).toBe('reclamation_forte');
    for (const id of [topicIdFor('x'.repeat(60), []), topicIdFor('Legal', ['legal', 'legal_2'])])
      expect(id).toMatch(/^[a-z0-9_]{2,32}$/);
  });

  it('normalises keywords and caps topics at 12', () => {
    expect(normaliseKeyword('  Charged  TWICE ')).toBe('charged twice');
    expect(normaliseKeyword('a')).toBeNull();
    expect(normaliseKeyword('x'.repeat(61))).toBeNull();
    expect(canAddTopic(DEFAULT_SENSITIVE_TOPICS)).toBeTrue();
    const twelve = Array.from({ length: 12 }, (_, i) => ({
      id: `t${i}x`,
      label: `Topic ${i}`,
      keywords: [],
      enabled: true,
    }));
    expect(canAddTopic(twelve)).toBeFalse();
  });

  it('checks team hours', () => {
    const tz = 'Asia/Kolkata';
    expect(hoursProblem({ mode: 'always', timezone: tz, windows: [] })).toBeNull();
    expect(hoursProblem({ mode: 'schedule', timezone: tz, windows: [] })).toContain(
      'at least one day',
    );
    expect(hoursProblem({ mode: 'schedule', timezone: 'Mars/Base', windows: [] })).toContain(
      'not a time zone',
    );
    expect(
      hoursProblem({
        mode: 'schedule',
        timezone: tz,
        windows: [{ day: 1, start: '19:00', end: '10:00' }],
      }),
    ).toBe('Monday: the end must be after the start.');
    expect(
      hoursProblem({
        mode: 'schedule',
        timezone: tz,
        windows: [{ day: 1, start: '10:00', end: '19:00' }],
      }),
    ).toBeNull();
  });
});
