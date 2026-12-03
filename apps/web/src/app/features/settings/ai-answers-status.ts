import type { WidgetSettings } from '@resolve/shared';
import { BLOCKER_COPY } from './widget-ai-answers';

/**
 * Settings > AI shows whether the chat widget's AI answers run (design 6.2): a read-only line,
 * configured in Settings > Chat widget, and a warning before a change here stops them.
 */
export type AiAnswersState = 'on' | 'off' | 'stopped' | 'unknown';

export interface AiAnswersStatus {
  readonly state: AiAnswersState;
  /** The value after "AI answers in chat:". */
  readonly value: 'On' | 'Off' | 'Unknown';
  /** Why answers are not running although they are turned on, or why the state is unknown. */
  readonly note: string | null;
}

/** The widget settings this needs; `null` when they could not be loaded. */
export type AiAnswersSource = Pick<WidgetSettings, 'aiAnswers' | 'aiAnswersAvailability'> | null;

export function aiAnswersStatus(widget: AiAnswersSource): AiAnswersStatus {
  if (!widget) {
    return {
      state: 'unknown',
      value: 'Unknown',
      note: 'Could not load the chat widget settings.',
    };
  }
  if (!widget.aiAnswers.enabled) return { state: 'off', value: 'Off', note: null };
  const { available, blockedBy } = widget.aiAnswersAvailability;
  if (available) return { state: 'on', value: 'On', note: null };
  const reasons = blockedBy.map((b) => BLOCKER_COPY[b].text).join(' ');
  return {
    state: 'stopped',
    value: 'Off',
    note: `Turned on in Chat widget, but stopped.${reasons ? ` ${reasons}` : ''}`,
  };
}

/**
 * Appended to the confirmation for turning AI off or turning personal data masking off: either
 * stops AI answers. Chats are not converted in bulk; each goes to the team on its next visitor
 * message (handover reason `ai_off`). Empty when AI answers are not running.
 */
export function aiAnswersStopWarning(status: AiAnswersStatus | null): string {
  if (status?.state === 'on') {
    return ' AI answers in the chat widget stop too: the next visitor message in a chat the AI is answering goes to your team.';
  }
  if (status?.state === 'unknown') {
    return ' If AI answers are on in the chat widget, they stop too: the next visitor message in a chat the AI is answering goes to your team.';
  }
  return '';
}
