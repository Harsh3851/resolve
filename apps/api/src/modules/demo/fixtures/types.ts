import type { AiChatGate, AiHandoverReason, TicketPriority, TicketStatus } from '@resolve/shared';

/*
 * Shapes of the demo workspace fixtures. Fixtures are plain, deterministic data: every time is
 * an offset in minutes before the moment the demo is created, so two demos seeded at the same
 * instant are identical apart from their ids. Customer addresses use the reserved example
 * domains only (RFC 2606), so no address in a demo can ever belong to a real person.
 */

/** Seeded members (besides the visitor, who signs in as Admin). */
export type FixtureMember = 'owner' | 'agent';

export interface FixtureTextMessage {
  /** Minutes before the demo was created. Strictly decreasing within a ticket (oldest first). */
  ago: number;
  /** `customer`: inbound mail/widget message; `agent`: a sent reply; `note`: an internal note. */
  from: 'customer' | 'agent' | 'note';
  /** Who wrote an agent reply or note (default `agent`). */
  by?: FixtureMember;
  text: string;
}

/** An answer the widget AI sent itself (AI-first chat, ADR-0019): cited sentences only. */
export interface FixtureAiAnswer {
  ago: number;
  from: 'ai';
  sentences: readonly FixtureDraftSentence[];
}

/** A fixed widget line (disclosure, handover, resolved); the text is the widget's default copy. */
export interface FixtureSystemLine {
  ago: number;
  from: 'system';
  line: 'intro' | 'handover' | 'resolved';
}

export type FixtureMessage = FixtureTextMessage | FixtureAiAnswer | FixtureSystemLine;

/**
 * The outcome of an AI-first widget chat (ADR-0019). Each visitor message before the outcome is
 * one AI turn: answered when an `ai` message follows it, otherwise the handover turn.
 */
export type FixtureAiChat =
  | {
      outcome: 'resolved';
      /** The visitor pressed "Yes" on the last answer. */
      summary: { intent: string; sentiment: number };
    }
  | { outcome: 'handed_over'; reason: AiHandoverReason; gate: AiChatGate };

export interface FixtureTriage {
  category: string;
  priority: TicketPriority;
  sentiment: 'negative' | 'neutral' | 'positive';
  /** ISO 639-1 code. */
  language: string;
  summary: string;
  confidence: { category: number; priority: number; sentiment: number; language: number };
}

export interface FixtureDraftSentence {
  text: string;
  /** Keys of the KB articles the sentence comes from (empty for greetings and closings). */
  sources: readonly string[];
}

/** A proposed AI draft answering the ticket's latest customer message. */
export interface FixtureDraft {
  sentences: readonly FixtureDraftSentence[];
  confidence: number;
}

/** A proposed agent tool action (internal tools only: they never call an external URL). */
export type FixtureAction =
  | { tool: 'escalate'; args: { priority: 'high' | 'urgent'; reason: string }; rationale: string }
  | { tool: 'tagTicket'; args: { tags: readonly string[] }; rationale: string };

export interface FixtureTicket {
  /** Stable key within the fixtures (`t01` ...): deterministic ids derive from it. */
  key: string;
  subject: string;
  channel: 'email' | 'widget';
  customer: { name: string; email: string };
  status: TicketStatus;
  priority: TicketPriority;
  /** One of the default AI categories, or null (not categorised yet). */
  category: string | null;
  /** -1, 0, 1 or null (not assessed). */
  sentiment: -1 | 0 | 1 | null;
  tags: readonly string[];
  assignee: FixtureMember | 'visitor' | null;
  /** Minutes before demo creation the ticket was resolved (resolved/closed tickets only). */
  resolvedAgo?: number;
  csat?: { score: 1 | 2 | 3 | 4 | 5; comment: string | null };
  messages: readonly FixtureMessage[];
  /** AI-first widget chat (widget tickets only). */
  aiChat?: FixtureAiChat;
  ai?: {
    triage?: FixtureTriage;
    draft?: FixtureDraft;
    actions?: readonly FixtureAction[];
  };
}

export interface FixtureArticle {
  key: string;
  title: string;
  /**
   * Restricted markdown: `## ` headings, plain paragraphs and `- ` / `1. ` lists. No links,
   * inline markup, HTML, code or tables (the seeder renders it without a markdown library).
   */
  body: string;
  collectionName: string;
  tags: readonly string[];
  /** Marked as a verified policy article (refund/approval/timeline claims may cite it). */
  verifiedPolicy?: boolean;
}
