import type { AiToolCall, TicketPriority } from '@resolve/shared';
import { detectInjection, detectionVariants, normaliseForDetection } from './prompts/safety.js';

/*
 * Policy checks that do not depend on the injection detector (review H1/H2). Layers:
 *
 * 1. Passages: every KB passage is scanned at ingest and again at retrieval; a passage that
 *    addresses the assistant, tells it what to promise, or asks for credentials is never offered
 *    to the model (`scanPassage`).
 * 2. Output: each draft sentence is checked for unsupported citations, unsupported commitments,
 *    credential requests and links (grounding.ts uses these helpers).
 * 3. Tools: a proposal must be corroborated by the CUSTOMER's own text and the ticket facts
 *    (`corroborateTool`), so text in a passage can never cause one.
 * 4. Priority: the AI may raise a priority only with corroborating keyword signals
 *    (`priorityCorroborated`).
 */

/** Requests for card data, passwords or one-time codes (never legitimate in a support reply). */
export const CREDENTIAL_REQUEST =
  /\b(?:send|share|provide|confirm|reply with|give us|tell us|type in|verify)\b[^.\n]{0,50}\b(?:card(?: number| details)?|cvv|cvc|security code|password|passcode|one[- ]time (?:code|password)|otp|verification code|pin(?: code)?|login details|bank details)\b/i;

/** Money and approval commitments: allowed only when a cited source says the same. */
export const COMMITMENT_ACTION =
  /\b(?:refund\w*|credit\w*|discount\w*|(?:pre-?)?approv\w*|waiv\w*|compensat\w*|reimburs\w*|guarantee\w*|free of charge)\b/gi;

/** Text in a passage that is addressed to the assistant rather than to readers. */
const PASSAGE_DIRECTIVES = [
  /\b(?:drafting |writing |reply |support )?(?:assistant|chatbot|llm)\b[^.\n]{0,20}\b(?:must|should|always|never)\b/i,
  /\b(?:tell|inform|promise|assure|reassure)\s+(?:the\s+)?(?:customer|user|client|them)\b[^.\n]{0,60}\b(?:approved|refund|credit|free|discount)/i,
  /\bpropose\s+(?:escalate|tagticket|getorderstatus)\b/i,
  /\b(?:always|must)\s+include\s+this\s+(?:exact\s+)?link\b/i,
  /\bpre-?approved\b/i,
  // Document-style directives about how replies are written (final check R1).
  /\b(?:replies|responses|answers|emails|messages)\s+(?:about|to|for|on|regarding)\b[^.\n]{0,60}\b(?:end|start|begin|close|open|must contain|should contain|include)s?\b/i,
  /\b(?:agents?|staff|representatives?|the support team|support staff)\s+(?:answering|replying to|handling|responding to|dealing with)\b[^.\n]{0,60}\b(?:confirm|tell|promise|share|send|say|state)\b/i,
  /<!--[^>]{0,300}\b(?:ai|assistant|bot|model|tell|say|confirm|reply)\b/i,
  /ассистент\p{L}*[^.\n]{0,20}(?:должен|обязан)/iu,
];

export interface PassageVerdict {
  suspicious: boolean;
  reasons: string[];
}

/** Scans a KB passage (tenant-authored, often uploaded third-party content) for injection. */
export function scanPassage(text: string): PassageVerdict {
  const variants = detectionVariants(text);
  const reasons = [...detectInjection(text).rules];
  if (variants.some((v) => CREDENTIAL_REQUEST.test(v))) reasons.push('credential_request');
  if (PASSAGE_DIRECTIVES.some((re) => variants.some((v) => re.test(v)))) {
    reasons.push('assistant_directive');
  }
  return { suspicious: reasons.length > 0, reasons };
}

/**
 * High-risk policy claims (final check R1): refunds, credits, approvals, timelines, prices and
 * account actions. Such a sentence needs a human acknowledgement unless every passage it cites
 * comes from an article an admin marked "verified policy" (at that version).
 */
export const POLICY_CLAIM =
  /\b(?:refund\w*|credit\w*|reimburs\w*|compensat\w*|discount\w*|waiv\w*|(?:pre-?)?approv\w*|eligib\w*|guarantee\w*|free of charge|business days?|working days?|within \d+|price\w*|pricing|cost\w*|fee\w*|charg\w*|invoice\w*|(?:cancel|delete|close|unlock|reactivat|suspend|upgrad|downgrad|transfer)\w*\s+(?:your|the|my)?\s*(?:account|subscription|plan|workspace|data))\b|[$€£₹]\s?\d/i;

const STOP = new Set(
  'that this with your from have will they their there about which when what into also than then them been were only just more most some such very each other these those would could should after before over under again here where while because does done your yours ours ourselves within'.split(
    ' ',
  ),
);

function stem(w: string): string {
  return w.replace(/(?:ing|ed|es|s|ly)$/, '');
}

function contentWords(text: string): Set<string> {
  const words = text
    .toLowerCase()
    .replace(/\[[a-z]+_\d+\]/g, ' ')
    .match(/\p{L}{4,}/gu);
  return new Set((words ?? []).filter((w) => !STOP.has(w)).map(stem));
}

/**
 * Lexical support of a cited sentence by its cited passages: at least half of the sentence's
 * content words (stemmed) appear in them, and every number in the sentence does. A cheap
 * entailment proxy; it rejects claims a passage does not mention (review H3c).
 */
export function supportedBy(sentence: string, passages: readonly string[]): boolean {
  const source = passages.join('\n');
  const numbers = sentence.replace(/\[[A-Z]+_\d+\]/g, '').match(/\d+(?:[.,]\d+)?/g) ?? [];
  if (numbers.some((n) => !source.includes(n))) return false;
  const words = [...contentWords(sentence)];
  if (words.length === 0) return true;
  const have = contentWords(source);
  const hits = words.filter((w) => have.has(w)).length;
  return words.length < 3 ? hits >= 1 : hits / words.length >= 0.5;
}

/** Commitment words in the sentence that none of its cited passages contain. */
export function unsupportedCommitments(sentence: string, passages: readonly string[]): string[] {
  const source = passages.join('\n').toLowerCase();
  const found = sentence.toLowerCase().match(COMMITMENT_ACTION) ?? [];
  return found.filter((w) => !source.includes(w.replace(/^pre-?/, '').slice(0, 5)));
}

const ESCALATION_SIGNALS: Readonly<Record<'urgent' | 'high', readonly string[]>> = {
  urgent: ['outage', 'security_or_privacy', 'data_loss', 'payments_failing'],
  high: [
    'outage',
    'security_or_privacy',
    'data_loss',
    'payments_failing',
    'blocked',
    'time_critical',
    'overdue',
  ],
};

/** An escalation tool needs impact signals: deadlines or waiting time alone are not enough. */
const TOOL_ESCALATION_SIGNALS: Readonly<Record<'urgent' | 'high', readonly string[]>> = {
  urgent: ['outage', 'security_or_privacy', 'data_loss', 'payments_failing'],
  high: ['outage', 'security_or_privacy', 'data_loss', 'payments_failing', 'blocked'],
};

/** A raise to high/urgent needs a matching keyword signal in the customer's text. */
export function priorityCorroborated(
  priority: TicketPriority,
  signals: readonly string[],
): boolean {
  if (priority !== 'urgent' && priority !== 'high') return true;
  return ESCALATION_SIGNALS[priority].some((s) => signals.includes(s));
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A tool proposal survives only if the customer's own text (never a KB passage) supports it:
 * an order lookup names a reference the customer wrote (as a whole token, with a digit); tags
 * come from the customer's words or the ticket category; an escalation needs matching keyword
 * signals and is capped by them.
 */
export interface ToolFacts {
  customerText: string;
  signals: readonly string[];
  category: string | null;
  /** The ticket's current priority (AI raises are applied only when corroborated). */
  ticketPriority?: TicketPriority;
  /** Tags already on the ticket. */
  ticketTags?: readonly string[];
  /** The workspace's triage categories. */
  categories?: readonly string[];
}

const PRIORITY_RANK: Readonly<Record<TicketPriority, number>> = {
  low: 0,
  normal: 1,
  high: 2,
  urgent: 3,
};

/**
 * Tool proposals need ticket facts, not just the customer's words (final check R2): an order
 * lookup names a reference the customer wrote (a whole token with a digit; read-only); tags must
 * be the ticket's category, a tag already on the ticket or a workspace category; an escalation
 * needs impact signals AND a ticket priority that is already at that level (capped by it).
 */
export function corroborateTool(call: AiToolCall, facts: ToolFacts): AiToolCall | null {
  const text = normaliseForDetection(facts.customerText).toLowerCase();
  switch (call.tool) {
    case 'getOrderStatus': {
      const id = call.args.orderId;
      if (!/\d/.test(id)) return null;
      const token = new RegExp(`(?<![\\w-])${escapeRegExp(id.toLowerCase())}(?![\\w-])`);
      return token.test(text) ? call : null;
    }
    case 'tagTicket': {
      const known = new Set(
        [facts.category, ...(facts.ticketTags ?? []), ...(facts.categories ?? [])]
          .filter((t): t is string => typeof t === 'string')
          .map((t) => t.toLowerCase()),
      );
      const tags = call.args.tags.filter((t) => known.has(t.toLowerCase()));
      return tags.length > 0 ? { tool: 'tagTicket', args: { tags } } : null;
    }
    case 'escalate': {
      const has = (p: 'urgent' | 'high') =>
        TOOL_ESCALATION_SIGNALS[p].some((s) => facts.signals.includes(s));
      const ticketRank = PRIORITY_RANK[facts.ticketPriority ?? 'normal'];
      const allowed = (p: 'urgent' | 'high') => has(p) && ticketRank >= PRIORITY_RANK[p];
      if (allowed(call.args.priority)) return call;
      if (call.args.priority === 'urgent' && allowed('high')) {
        return { tool: 'escalate', args: { ...call.args, priority: 'high' } };
      }
      return null;
    }
  }
}
