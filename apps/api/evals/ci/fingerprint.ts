import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_AI_CATEGORIES } from '@resolve/shared';
import {
  DRAFT_PROMPT_VERSION,
  draftSystemPrompt,
  draftUserPrompt,
} from '../../src/modules/ai/prompts/draft.js';
import {
  CHAT_PROMPT_VERSION,
  chatSystemPrompt,
  chatUserPrompt,
} from '../../src/modules/ai/prompts/chat.js';
import { JUDGE_PROMPT_VERSION, judgeSystemPrompt } from '../../src/modules/ai/entailment.js';
import { sourceBlock, untrustedBlock } from '../../src/modules/ai/prompts/safety.js';
import {
  TRIAGE_PROMPT_VERSION,
  triageSystemPrompt,
  triageUserPrompt,
} from '../../src/modules/ai/prompts/triage.js';

/*
 * Cassette integrity (Phase 8). Cassettes are keyed by the exact prompt, so a changed template is
 * already a replay miss; this fingerprint makes the failure fast and explicit. It hashes what the
 * templates render for fixed fixtures (system prompts for every tool configuration, user prompts,
 * the untrusted/source block wrappers) plus the prompt versions. `cassette-fingerprints.json`
 * records the fingerprint the cassettes were recorded with; the CI gate refuses to replay when
 * they differ.
 *
 *   npm run eval:fingerprint -w @resolve/api               # check
 *   npm run eval:fingerprint -w @resolve/api -- --write    # after re-recording the cassettes
 */

const HERE = fileURLToPath(new URL('.', import.meta.url));
export const FINGERPRINT_FILE = join(HERE, 'cassette-fingerprints.json');
/** Cassette files the fingerprint vouches for (relative to evals/ai). */
export const CASSETTES = [
  'cassettes/groq__openai_gpt-oss-20b.json',
  'cassettes/chat__groq.json',
  'cassettes/chat__retrieval.json',
] as const;

export const RERECORD_HINT = [
  'Re-record the cassettes with live calls (needs GROQ_API_KEY, e.g. `set -a; . ~/.config/resolve/ai.env; set +a`):',
  '  npm run eval:ai -w @resolve/api -- --record',
  '  npm run eval:chat -w @resolve/api -- --record   (AI-first chat, ADR-0019)',
  'smoke-test the providers with `npm run test:ai-live -w @resolve/api`,',
  'then `npm run eval:fingerprint -w @resolve/api -- --write` and commit the cassettes and the fingerprint',
  '(and the baseline with `--write-baseline` if the metrics changed on purpose).',
].join('\n');

export function promptFingerprint(): {
  fingerprint: string;
  promptVersions: Record<string, string>;
} {
  const categories = [...DEFAULT_AI_CATEGORIES];
  const parts = [
    TRIAGE_PROMPT_VERSION,
    DRAFT_PROMPT_VERSION,
    triageSystemPrompt(categories),
    triageUserPrompt({
      categories,
      subject: 'Fixture subject',
      messages: ['Fixture message one.', 'Fixture message two.'],
      signals: ['fixture-signal'],
    }),
    ...[true, false].flatMap((toolsEnabled) =>
      [true, false].map((orderLookup) => draftSystemPrompt({ toolsEnabled, orderLookup })),
    ),
    draftUserPrompt({
      conversation: ['[customer] Fixture question?'],
      subject: 'Fixture subject',
      customer: '[NAME_1]',
      sources: [{ n: 1, heading: 'Fixture heading', text: 'Fixture passage.' }],
      toolsEnabled: true,
      orderLookup: true,
    }),
    untrustedBlock('FIXTURE', 'fixture text'),
    sourceBlock(1, 'Fixture heading', 'fixture text'),
    // AI-first chat (ADR-0019) and the judge it shares with drafts.
    CHAT_PROMPT_VERSION,
    JUDGE_PROMPT_VERSION,
    chatSystemPrompt({ topics: ['billing_dispute', 'legal'] }),
    chatUserPrompt({
      history: ['[visitor] Fixture question?'],
      question: 'Fixture follow-up?',
      sources: [{ n: 1, heading: 'Fixture heading', text: 'Fixture passage.' }],
    }),
    judgeSystemPrompt(),
  ];
  return {
    fingerprint: createHash('sha256').update(JSON.stringify(parts)).digest('hex'),
    promptVersions: {
      triage: TRIAGE_PROMPT_VERSION,
      draft: DRAFT_PROMPT_VERSION,
      chat: CHAT_PROMPT_VERSION,
      judge: JUDGE_PROMPT_VERSION,
    },
  };
}

interface Recorded {
  fingerprint: string;
  promptVersions: Record<string, string>;
  cassettes: Record<string, string>;
}

const cassetteHash = (file: string) =>
  createHash('sha256')
    .update(readFileSync(join(HERE, '..', 'ai', file)))
    .digest('hex');

/** Null when the cassettes match the current templates; otherwise why they are stale. */
export function checkCassettes(): string | null {
  if (!existsSync(FINGERPRINT_FILE)) {
    return 'no recorded fingerprint: the cassettes were never verified against the current prompt templates (evals/ci/cassette-fingerprints.json is written after a successful re-record).';
  }
  const recorded = JSON.parse(readFileSync(FINGERPRINT_FILE, 'utf8')) as Recorded;
  const now = promptFingerprint();
  if (recorded.fingerprint !== now.fingerprint) {
    return `prompt templates changed since the cassettes were recorded (recorded with ${JSON.stringify(
      recorded.promptVersions,
    )}, now ${JSON.stringify(now.promptVersions)}).`;
  }
  for (const file of CASSETTES) {
    if (!existsSync(join(HERE, '..', 'ai', file))) return `cassette ${file} is missing.`;
    if (recorded.cassettes[file] !== cassetteHash(file)) {
      return `cassette ${file} changed without a new fingerprint (run the --write step after re-recording).`;
    }
  }
  return null;
}

function main(): void {
  if (process.argv.includes('--write')) {
    const now = promptFingerprint();
    const recorded: Recorded = {
      ...now,
      cassettes: Object.fromEntries(CASSETTES.map((f) => [f, cassetteHash(f)])),
    };
    writeFileSync(FINGERPRINT_FILE, `${JSON.stringify(recorded, null, 2)}\n`);
    process.stdout.write(`fingerprint ${now.fingerprint.slice(0, 12)} written\n`);
    return;
  }
  const stale = checkCassettes();
  if (stale) {
    process.stderr.write(`Stale cassettes: ${stale}\n${RERECORD_HINT}\n`);
    process.exit(1);
  }
  process.stdout.write('cassettes match the current prompt templates\n');
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) main();
