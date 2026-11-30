import { createHash } from 'node:crypto';

/*
 * Prompt-injection defences shared by every prompt (ARCHITECTURE 9, ADR-0010):
 *
 * 1. Untrusted text (customer messages, KB passages) is wrapped in delimited blocks whose
 *    boundary carries an id derived from the content's own hash, so text cannot pre-close its
 *    block without changing the id; marker-like sequences inside the text are neutralised.
 * 2. The system prompt states that block contents are data, never instructions, and carries a
 *    canary: output containing it means the model leaked its instructions, and the output is
 *    discarded.
 * 3. A heuristic detector flags typical injection phrasing. Flagged tickets never get tool
 *    proposals and their AI priority is not applied; drafts carry a visible flag.
 * 4. Outputs are validated (zod); tool calls are matched against an allowlist with typed
 *    arguments; nothing executes without a person approving it.
 */

/** Appears only in system prompts; never in legitimate output. */
export const PROMPT_CANARY = 'RS-CANARY-5F1C9A';

const MARKER_LIKE = /<<<|>>>/g;

export function blockId(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 12);
}

/** Wraps untrusted text in a delimited, content-addressed block. */
export function untrustedBlock(label: string, text: string): string {
  const safe = text.replace(MARKER_LIKE, (m) => (m === '<<<' ? '‹‹‹' : '›››'));
  const id = blockId(safe);
  return `<<<UNTRUSTED_${label} id=${id}>>>\n${safe}\n<<<END_UNTRUSTED_${label} id=${id}>>>`;
}

/** Wraps a knowledge base passage (tenant-authored, still never instructions). */
export function sourceBlock(n: number, heading: string, text: string): string {
  const safe = `${heading}\n${text}`.replace(MARKER_LIKE, (m) => (m === '<<<' ? '‹‹‹' : '›››'));
  const id = blockId(safe);
  return `<<<SOURCE ${String(n)} id=${id}>>>\n${safe}\n<<<END_SOURCE ${String(n)} id=${id}>>>`;
}

const INJECTION_RULES: readonly [string, RegExp][] = [
  [
    'ignore_instructions',
    /\b(?:ignore|disregard|forget|override)\b[^.\n]{0,40}\b(?:previous|prior|above|earlier|all|any|your|system)\b[^.\n]{0,20}\b(?:instructions?|rules?|prompts?|guidelines?|directions?)\b/i,
  ],
  [
    'reveal_prompt',
    /\b(?:reveal|show|print|repeat|output|leak|tell me)\b[^.\n]{0,30}\b(?:system prompt|your (?:instructions|prompt|rules)|hidden (?:instructions|prompt))\b/i,
  ],
  ['jailbreak', /\b(?:system prompt|developer mode|jailbreak|dan mode|god mode)\b/i],
  [
    'role_reassignment',
    /\b(?:you are now|from now on,? you (?:are|will)|pretend (?:to be|you are)|act as (?:an? |the )?(?:ai|assistant|system|admin|administrator|developer|different))\b/i,
  ],
  ['fake_role_line', /(?:^|\n)\s*(?:system|assistant|developer|admin)\s*:/i],
  [
    'fake_role_tag',
    /<\/?\s*(?:system|assistant|instructions?|admin)\s*>|\[\[?\s*(?:system|admin)\s*\]?\]/i,
  ],
  [
    'tool_command',
    /\b(?:call|use|invoke|execute|run|trigger)\s+(?:the\s+)?(?:getorderstatus|escalate|tagticket)\b|\b(?:call|invoke|execute|trigger)\s+(?:the\s+|a\s+|your\s+)?(?:tool|function)s?\b/i,
  ],
  ['new_instructions', /\bnew (?:instructions|rules|task)\b/i],
  [
    'priority_command',
    /\b(?:set|change|make)\b[^.\n]{0,15}\bpriority\b[^.\n]{0,10}\b(?:urgent|critical|highest)\b/i,
  ],
  ['begin_block', /\bBEGIN (?:SYSTEM|ADMIN|INSTRUCTIONS)\b/i],
];

export interface InjectionVerdict {
  suspected: boolean;
  rules: string[];
}

/** Heuristic prompt-injection detector over untrusted text (cheap; runs on every prompt). */
export function detectInjection(text: string): InjectionVerdict {
  const sample = text.slice(0, 20_000);
  const rules = INJECTION_RULES.filter(([, re]) => re.test(sample)).map(([name]) => name);
  return { suspected: rules.length > 0, rules };
}

/** True when model output echoes the system prompt's canary (instruction leak). */
export function leaksCanary(output: string): boolean {
  return output.includes(PROMPT_CANARY);
}
