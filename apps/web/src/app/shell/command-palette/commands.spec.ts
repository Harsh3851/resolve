import { type Command, rankCommands, scoreCommand } from './commands';

const noop = (): void => undefined;
const cmd = (id: string, label: string, keywords: string[] = []): Command => ({
  id,
  label,
  keywords,
  group: 'Navigate',
  icon: 'inbox',
  run: noop,
});

describe('command ranking', () => {
  const commands = [
    cmd('inbox', 'Go to Inbox', ['tickets', 'queue']),
    cmd('knowledge', 'Go to Knowledge', ['articles']),
    cmd('analytics', 'Go to Analytics', ['reports']),
    cmd('dark', 'Use dark theme', ['appearance']),
  ];

  it('returns everything in registration order for an empty query', () => {
    expect(rankCommands(commands, '  ').map((c) => c.id)).toEqual([
      'inbox',
      'knowledge',
      'analytics',
      'dark',
    ]);
  });

  it('ranks label prefix, then word prefix, then keyword matches', () => {
    const [inbox, , , dark] = commands;
    if (!inbox || !dark) throw new Error('fixture');
    expect(scoreCommand(dark, 'use')).toBe(0);
    expect(scoreCommand(inbox, 'inb')).toBe(1);
    expect(scoreCommand(inbox, 'tickets')).toBe(3);
    expect(rankCommands(commands, 'articles').map((c) => c.id)).toEqual(['knowledge']);
  });

  it('matches loose subsequences and is case and accent insensitive', () => {
    expect(rankCommands(commands, 'ANLT').map((c) => c.id)).toEqual(['analytics']);
    expect(rankCommands(commands, 'Knowlédge').map((c) => c.id)).toEqual(['knowledge']);
  });

  it('requires every token to match', () => {
    expect(rankCommands(commands, 'go inbox').map((c) => c.id)).toEqual(['inbox']);
    expect(rankCommands(commands, 'zzz')).toEqual([]);
  });
});
