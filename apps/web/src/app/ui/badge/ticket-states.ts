import type {
  TicketPriority as SharedTicketPriority,
  TicketStatus as SharedTicketStatus,
} from '@resolve/shared';
import { type IconName } from '../icon/icons';
import { type BadgeTone } from './badge.component';

/*
 * Visual vocabulary for ticket state. Status and priority are the shared Phase 3 types
 * (type-only imports keep zod out of the initial bundle); the arrays below are the UI order
 * (most urgent first) and the maps are the UI mapping.
 */
export type TicketPriority = SharedTicketPriority;
export const TICKET_PRIORITIES = [
  'urgent',
  'high',
  'normal',
  'low',
] as const satisfies readonly TicketPriority[];

export type TicketStatus = SharedTicketStatus;
export const TICKET_STATUSES = [
  'open',
  'pending',
  'resolved',
  'closed',
] as const satisfies readonly TicketStatus[];

/** Triage scores sentiment from -1 to 1; the UI shows it in three buckets. */
export const SENTIMENTS = ['positive', 'neutral', 'negative'] as const;
export type Sentiment = (typeof SENTIMENTS)[number];

/** Derived from `slaDueAt` and `firstResponseAt`/`resolvedAt` against the workspace SLA policy. */
export const SLA_STATES = ['on_track', 'at_risk', 'breached', 'met'] as const;
export type SlaState = (typeof SLA_STATES)[number];

export interface StateStyle {
  readonly label: string;
  readonly tone: BadgeTone;
  readonly icon: IconName;
  /** Longer explanation for tooltips and screen readers. */
  readonly description: string;
}

export const PRIORITY_STYLES: Record<TicketPriority, StateStyle> = {
  urgent: {
    label: 'Urgent',
    tone: 'danger',
    icon: 'octagon-alert',
    description: 'Respond immediately; customer impact is severe.',
  },
  high: { label: 'High', tone: 'orange', icon: 'signal-high', description: 'Respond today.' },
  normal: {
    label: 'Normal',
    tone: 'neutral',
    icon: 'signal-medium',
    description: 'Standard response targets apply.',
  },
  low: {
    label: 'Low',
    tone: 'neutral',
    icon: 'signal-low',
    description: 'Respond when time allows.',
  },
};

export const STATUS_STYLES: Record<TicketStatus, StateStyle> = {
  open: {
    label: 'Open',
    tone: 'info',
    icon: 'circle-dot',
    description: 'Needs a reply or action from the team.',
  },
  pending: {
    label: 'Pending',
    tone: 'warning',
    icon: 'circle-dashed',
    description: 'Waiting for the customer to reply.',
  },
  resolved: {
    label: 'Resolved',
    tone: 'success',
    icon: 'circle-check',
    description: 'Answered; reopens if the customer replies.',
  },
  closed: {
    label: 'Closed',
    tone: 'neutral',
    icon: 'archive',
    description: 'Archived and read-only.',
  },
};

export const SENTIMENT_STYLES: Record<Sentiment, StateStyle> = {
  positive: {
    label: 'Positive',
    tone: 'success',
    icon: 'face-smile',
    description: 'Customer tone is positive.',
  },
  neutral: {
    label: 'Neutral',
    tone: 'neutral',
    icon: 'face-neutral',
    description: 'No strong sentiment detected.',
  },
  negative: {
    label: 'Negative',
    tone: 'danger',
    icon: 'face-frown',
    description: 'Customer is unhappy.',
  },
};

export const SLA_STYLES: Record<SlaState, StateStyle> = {
  on_track: {
    label: 'On track',
    tone: 'success',
    icon: 'clock',
    description: 'Within the response target.',
  },
  at_risk: {
    label: 'At risk',
    tone: 'warning',
    icon: 'timer',
    description: 'Close to the response target.',
  },
  breached: {
    label: 'Breached',
    tone: 'danger',
    icon: 'triangle-alert',
    description: 'Response target missed.',
  },
  met: { label: 'Met', tone: 'success', icon: 'circle-check', description: 'Target achieved.' },
};
