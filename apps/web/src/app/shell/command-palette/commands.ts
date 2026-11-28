import { type IconName } from '../../ui/icon/icons';

export type CommandGroup = 'Navigate' | 'Preferences' | 'Account';

export interface Command {
  readonly id: string;
  readonly label: string;
  readonly group: CommandGroup;
  readonly icon: IconName;
  readonly keywords?: readonly string[];
  readonly shortcut?: string | null;
  /** Shown on the right, e.g. "Current" for the active theme. */
  readonly hint?: string | null;
  readonly run: () => void;
}

export const GROUP_ORDER: readonly CommandGroup[] = ['Navigate', 'Preferences', 'Account'];

function normalise(s: string): string {
  return s.toLowerCase().normalize('NFKD').replace(/\p{M}/gu, '');
}

function isSubsequence(needle: string, hay: string): boolean {
  let i = 0;
  for (const ch of hay) if (ch === needle[i]) i++;
  return i === needle.length;
}

/**
 * Lower is better; `null` means no match. Order: label prefix, word prefix in the label,
 * substring in the label, keyword match, then a loose subsequence match ("anl" -> Analytics).
 */
export function scoreCommand(command: Command, query: string): number | null {
  const q = normalise(query.trim());
  if (!q) return 0;
  const label = normalise(command.label);
  const keywords = (command.keywords ?? []).map(normalise);
  const tokens = q.split(/\s+/);
  const hay = [label, ...keywords].join(' ');
  if (tokens.every((t) => hay.includes(t))) {
    if (label.startsWith(q)) return 0;
    if (label.split(/\s+/).some((w) => w.startsWith(q))) return 1;
    if (label.includes(q)) return 2;
    return 3;
  }
  if (isSubsequence(q.replace(/\s+/g, ''), label)) return 4;
  return null;
}

/** Filters and ranks commands; ties keep their registration order. */
export function rankCommands(commands: readonly Command[], query: string): Command[] {
  return commands
    .map((command, index) => ({ command, index, score: scoreCommand(command, query) }))
    .filter((r): r is { command: Command; index: number; score: number } => r.score !== null)
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .map((r) => r.command);
}
