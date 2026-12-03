import { describe, expect, it } from 'vitest';
import { checkGrounding } from '../../src/modules/ai/grounding.js';
import { draftOutputSchema } from '../../src/modules/ai/prompts/draft.js';
import { triageOutputSchema } from '../../src/modules/ai/prompts/triage.js';
import type { LlmRequest } from '../../src/modules/ai/providers/types.js';
import {
  DEFAULT_DEMO_LIMITS,
  demoEmail,
  demoLimitsFromEnv,
  isDemoAddress,
  sessionOfDemoEmail,
} from '../../src/modules/demo/config.js';
import { DEMO_ARTICLES } from '../../src/modules/demo/fixtures/kb.js';
import { DEMO_TICKETS } from '../../src/modules/demo/fixtures/tickets.js';
import {
  AI_HANDOVER_TAG,
  AI_RESOLVED_TAG,
  CONTRACTS,
  type ApiContract,
  type ContractName,
} from '@resolve/shared';
import { DEMO_ALLOWED } from '../../src/modules/demo/gate.js';
import { seededObjectId } from '../../src/modules/demo/ids.js';
import { renderFixtureMarkdown } from '../../src/modules/demo/markdown.js';
import { RECORDED_LABEL, recordedResponse } from '../../src/modules/demo/recorded.js';
import { buildSeed, DEMO_SLA, fixtureChunks, type SeedInput } from '../../src/modules/demo/seed.js';
import { clientBuckets } from '../../src/modules/demo/service.js';

const SESSION = '01JDZ8Q6V3C2M4X7Y9B0N1P2R3';
const input = (over: Partial<SeedInput> = {}): SeedInput => ({
  sessionId: SESSION,
  workspaceId: '01JDZ8Q6V3C2M4X7Y9B0N1P2R4',
  now: new Date('2026-12-01T10:00:00.000Z'),
  members: {
    owner: '01JDZ8Q6V3C2M4X7Y9B0N1P2R5',
    agent: '01JDZ8Q6V3C2M4X7Y9B0N1P2R6',
    visitor: '01JDZ8Q6V3C2M4X7Y9B0N1P2R7',
  },
  embeddingModel: 'baai/bge-small-en-v1.5:cls',
  vectors: new Map(fixtureChunks().map((c) => [c.hash, Buffer.alloc(384 * 4, 1)])),
  ...over,
});

const req = (system: string): LlmRequest => ({
  system,
  messages: [{ role: 'user', content: 'x' }],
  json: true,
  maxTokens: 10,
  temperature: 0,
});

describe('demo seed (pure builder)', () => {
  it('is deterministic: the same session and moment give identical documents', () => {
    expect(JSON.stringify(buildSeed(input()))).toBe(JSON.stringify(buildSeed(input())));
  });

  it('another session gets the same content under different ids', () => {
    const a = buildSeed(input());
    const b = buildSeed(input({ sessionId: '01JDZ8Q6V3C2M4X7Y9B0N1P2R9' }));
    expect(a.tickets.map((t) => t.subject)).toEqual(b.tickets.map((t) => t.subject));
    const ids = new Set(a.tickets.map((t) => String(t._id)));
    expect(b.tickets.some((t) => ids.has(String(t._id)))).toBe(false);
  });

  it('has the promised shape: 28 tickets, 10 public articles, AI work, SLA variety, 30 days', () => {
    const d = buildSeed(input());
    expect(d.tickets).toHaveLength(28);
    expect(d.kbDocuments).toHaveLength(10);
    expect(d.kbDocuments.every((k) => k.status === 'published' && k.visibility === 'public')).toBe(
      true,
    );
    expect(d.kbChunks.length).toBeGreaterThanOrEqual(10);
    expect(d.triage.length).toBeGreaterThanOrEqual(4);
    expect(d.drafts.length).toBeGreaterThanOrEqual(3);
    expect(d.actions.length).toBeGreaterThanOrEqual(1);
    expect(d.tickets.filter((t) => t.slaBreached).length).toBeGreaterThan(0);
    expect(d.slaJobs.length).toBeGreaterThan(0);
    expect(d.analyticsDays).toHaveLength(30);
    expect(new Set(d.tickets.map((t) => t.number)).size).toBe(28);
    // Ticket numbers follow arrival order.
    const byNumber = [...d.tickets].sort((x, y) => x.number - y.number);
    for (let i = 1; i < byNumber.length; i++) {
      expect(byNumber[i]?.createdAt.getTime()).toBeGreaterThanOrEqual(
        byNumber[i - 1]?.createdAt.getTime() ?? 0,
      );
    }
  });

  it('seeded drafts pass the real ground check (only unverified policy claims are held back)', () => {
    for (const draft of buildSeed(input()).drafts) {
      expect(draft.grounding.citedSentences).toBe(draft.grounding.factualSentences);
      expect(draft.grounding.removedSentences).toBe(0);
      for (const i of draft.issues ?? []) expect(i.reasons).toEqual(['unverified_policy_claim']);
    }
  });

  it('seeds the three AI-first widget chats with their turn logs (ADR-0019)', () => {
    const d = buildSeed(input());
    const now = input().now.getTime();
    const chats = d.tickets.filter((t) => t.aiChat);
    expect(chats.map((t) => t.aiChat?.state).sort()).toEqual([
      'ai_resolved',
      'handed_over',
      'handed_over',
    ]);
    expect(d.chatTurns).toHaveLength(3);
    const thread = (id: unknown) => d.messages.filter((m) => String(m.ticketId) === String(id));
    const turnsOf = (id: unknown) => d.chatTurns.filter((x) => String(x.ticketId) === String(id));

    // Resolved by the AI: the visitor confirmed; the SLA clock never started.
    const resolved = chats.find((t) => t.aiChat?.state === 'ai_resolved');
    if (!resolved?.aiChat) throw new Error('no resolved chat');
    expect(resolved.status).toBe('resolved');
    expect(resolved.slaStartedAt).toBeNull();
    expect(resolved.sla.firstResponseDueAt).toBeNull();
    expect(resolved.firstResponseAt).toBeNull();
    expect(resolved.tags).toContain(AI_RESOLVED_TAG);
    expect(resolved.counts.ai).toBe(1);
    expect(resolved.aiChat.resolution?.by).toBe('visitor_confirmed');
    const lines = thread(resolved._id);
    expect(lines.map((m) => m.ai?.kind ?? m.authorType)).toEqual([
      'customer',
      'intro',
      'answer',
      'resolved',
    ]);
    const answer = lines.find((m) => m.ai?.kind === 'answer');
    expect(answer?.authorType).toBe('ai');
    expect(answer?.ai?.citations).toHaveLength(2);
    expect(String(resolved.aiChat.lastAnswerId)).toBe(String(answer?._id));
    const [turn] = turnsOf(resolved._id);
    expect(turn).toMatchObject({ decision: 'answered', gate: 'checks', feedback: 'helpful' });
    expect(String(turn?._id)).toBe(String(answer?.ai?.turnId));
    expect(turn?.sources.every((x) => x.similarity >= 0.7 && x.verified)).toBe(true);
    // The fixture answer passes the real ground check against the passages it cites.
    const passages = (turn?.sources ?? []).map((x, i) => ({
      n: i + 1,
      text: d.kbChunks.find((c) => String(c._id) === x.chunkId)?.text ?? '',
    }));
    const sentences = (answer?.text ?? '')
      .split(/(?<=\.)\s+/)
      .map((text) => ({ text, sources: passages.map((x) => x.n) }));
    const ground = checkGrounding(sentences, passages, lines[0]?.text ?? '', {
      linkDomains: [],
      verifiedSources: new Set(passages.map((x) => x.n)),
    });
    expect(ground.removedSentences).toBe(0);
    expect(ground.issues).toEqual([]);

    // Handed over: the SLA starts at the handover, AI lines never count as a first response.
    const handed = chats.filter((t) => t.aiChat?.state === 'handed_over');
    for (const t of handed) {
      const at = t.aiChat?.handover?.at;
      if (!at) throw new Error('no handover time');
      expect(t.slaStartedAt?.getTime()).toBe(at.getTime());
      expect(t.sla.firstResponseDueAt?.getTime()).toBe(
        at.getTime() + DEMO_SLA[t.priority].firstResponseMins * 60_000,
      );
      expect(at.getTime()).toBeLessThan(now);
      expect(t.tags).toContain(AI_HANDOVER_TAG);
      expect(t.counts.ai).toBe(0);
      expect(thread(t._id).some((m) => m.ai?.kind === 'intro')).toBe(false);
      const [handover] = turnsOf(t._id);
      expect(handover).toMatchObject({ decision: 'handover', judge: 'skipped', provider: null });
      if (t.firstResponseAt) expect(t.firstResponseAt.getTime()).toBeGreaterThan(at.getTime());
    }
    const asked = handed.find((t) => t.aiChat?.handover?.reason === 'customer_requested');
    // The Hinglish request matches the real free rule (no model call).
    expect(asked?.aiChat?.handover).toMatchObject({
      gate: 'rules',
      matched: 'agent se baat karni hai',
    });
    const unknown = handed.find((t) => t.aiChat?.handover?.reason === 'no_kb_match');
    expect(unknown?.aiChat?.handover?.gate).toBe('retrieval');
    expect(unknown?.firstResponseAt).not.toBeNull();
  });

  it('fixtures contain reserved example addresses only, and no links', () => {
    const text = JSON.stringify([DEMO_TICKETS, DEMO_ARTICLES]);
    for (const m of text.matchAll(/[\w.+-]+@([\w-]+(?:\.[\w-]+)+)/g)) {
      expect(['example.com', 'example.org', 'example.net']).toContain(m[1]);
    }
    expect(text).not.toMatch(/https?:\/\//);
  });

  it('seeded ObjectIds keep time order', () => {
    const a = seededObjectId(SESSION, 'k', '1', new Date('2026-01-01T00:00:00Z'));
    const b = seededObjectId(SESSION, 'k', '1', new Date('2026-01-02T00:00:00Z'));
    expect(String(a) < String(b)).toBe(true);
    expect(String(seededObjectId(SESSION, 'k', '1', new Date('2026-01-01T00:00:00Z')))).toBe(
      String(a),
    );
  });
});

describe('demo article rendering', () => {
  it('escapes text and renders the subset only', () => {
    const html = renderFixtureMarkdown('## Steps & tips\n\nOpen Account > Orders.\n\n- one\n- two');
    expect(html).toBe(
      '<h2>Steps &amp; tips</h2>\n<p>Open Account &gt; Orders.</p>\n<ul><li>one</li><li>two</li></ul>',
    );
    expect(() => renderFixtureMarkdown('Hello <script>x</script>')).toThrow();
    expect(() => renderFixtureMarkdown('[link](https://x)')).toThrow();
  });
});

describe('recorded AI responses', () => {
  it('validate against the live output schemas and are labelled', () => {
    const triage = triageOutputSchema().parse(
      JSON.parse(recordedResponse(req('the triage classifier'), 'groq').text),
    );
    expect(triage.summary).toContain(RECORDED_LABEL);
    expect(Math.max(...Object.values(triage.confidence))).toBeLessThan(0.5);
    const draft = draftOutputSchema.parse(
      JSON.parse(recordedResponse(req('You draft replies for agents'), 'groq').text),
    );
    expect(draft.needsHuman).toBe(true);
    expect(JSON.stringify(draft.sentences)).toContain(RECORDED_LABEL);
    expect(recordedResponse(req('a strict fact checker'), 'groq').text).toBe('{"verdicts":[]}');
    expect(() => recordedResponse(req('something else'), 'groq')).toThrow();
  });
});

describe('demo gate helpers', () => {
  it('demo principals may use an allowlist only: every other authenticated route is refused', () => {
    const refused = (Object.keys(CONTRACTS) as ContractName[]).filter((name) => {
      const c = CONTRACTS[name] as ApiContract;
      return (c.auth === 'bearer' || c.auth === 'bearerOrApiKey') && !DEMO_ALLOWED.has(name);
    });
    for (const dangerous of [
      'createWorkspace',
      'updateWorkspace',
      'deleteWorkspace',
      'transferOwnership',
      'createInvite',
      'createApiKey',
      'createChannel',
      'createWebhookEndpoint',
      'testWebhookEndpoint',
      'upsertOrderStatusTool',
      'updateAiSettings',
      'uploadKbDocument',
      'reindexKb',
      'changePassword',
      'resendVerification',
      'updateMemberRole',
      'rebuildAnalytics',
      'createMailPause',
    ] as ContractName[]) {
      expect(DEMO_ALLOWED.has(dangerous), dangerous).toBe(false);
    }
    expect(refused.length).toBeGreaterThan(20);
    for (const name of DEMO_ALLOWED) expect(CONTRACTS[name], name).toBeDefined();
  });

  it('keys clients by IPv6 /64 and IPv4 /32, networks by /48 and /24', () => {
    const a = clientBuckets('2001:db8:1:1::1');
    const b = clientBuckets('2001:db8:1:1:ffff:ffff:ffff:ffff');
    const c = clientBuckets('2001:db8:1:2::1');
    expect(a.prefix).toBe(b.prefix);
    expect(a.prefix).not.toBe(c.prefix);
    expect(a.network).toBe(c.network);
    expect(clientBuckets('192.0.2.1').network).toBe(clientBuckets('192.0.2.200').network);
    expect(clientBuckets('192.0.2.1').prefix).not.toBe(clientBuckets('192.0.2.2').prefix);
    expect(clientBuckets('::ffff:192.0.2.1').prefix).toBe(clientBuckets('192.0.2.1').prefix);
    expect(a.prefix).not.toContain('2001');
  });

  it('demo account addresses are reserved and name their session', () => {
    const email = demoEmail(SESSION, 'visitor');
    expect(isDemoAddress(email)).toBe(true);
    expect(email.endsWith('.invalid')).toBe(true);
    expect(sessionOfDemoEmail(email)).toBe(SESSION);
    expect(sessionOfDemoEmail('someone@example.com')).toBeNull();
  });

  it('reads limits from the environment and fails fast on bad values', () => {
    expect(demoLimitsFromEnv({})).toEqual(DEFAULT_DEMO_LIMITS);
    // Off unless explicitly enabled (release security RS-M1).
    expect(demoLimitsFromEnv({}).enabled).toBe(false);
    expect(demoLimitsFromEnv({ DEMO_ENABLED: 'true' }).enabled).toBe(true);
    expect(demoLimitsFromEnv({ DEMO_ENABLED: 'true', DEMO_MAX_CONCURRENT: '5' })).toMatchObject({
      enabled: true,
      maxConcurrent: 5,
    });
    expect(() => demoLimitsFromEnv({ DEMO_MAX_CONCURRENT: 'many' })).toThrow(/demo configuration/);
    // The demo token pool: 10 % of the provider's daily token budget unless configured (D-1).
    expect(DEFAULT_DEMO_LIMITS.aiTokenShare).toBe(0.1);
    expect(demoLimitsFromEnv({ DEMO_AI_TOKEN_SHARE: '0.05' }).aiTokenShare).toBe(0.05);
    expect(demoLimitsFromEnv({ DEMO_AI_TOKEN_SHARE: '0' }).aiTokenShare).toBe(0);
    expect(() => demoLimitsFromEnv({ DEMO_AI_TOKEN_SHARE: '1.5' })).toThrow(/demo configuration/);
    expect(() => demoLimitsFromEnv({ DEMO_AI_TOKEN_SHARE: '-0.1' })).toThrow(/demo configuration/);
  });
});
