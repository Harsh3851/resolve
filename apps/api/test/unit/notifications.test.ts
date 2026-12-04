import { EventEmitter } from 'node:events';
import type { ServerResponse } from 'node:http';
import type { Role, SseActor, SseEventType } from '@resolve/shared';
import { describe, expect, it } from 'vitest';
import type { EventDoc } from '../../src/infra/mongo/outbox.js';
import { notificationsHook } from '../../src/modules/notifications/compose.js';
import {
  capRecipients,
  clip,
  customerLabel,
  NOTIFICATION_FANOUT_JOB,
  NotificationsService,
  selectRecipients,
  WEBSITE_VISITOR,
  type FanoutPayload,
  type Recipient,
} from '../../src/modules/notifications/service.js';
import { RealtimeHub } from '../../src/modules/realtime/hub.js';
import {
  projectForRecipient,
  RECIPIENTS_PER_EVENT,
} from '../../src/modules/realtime/recipient-events.js';
import { silentLogger } from '../helpers/test-app.js';

const WS = '01JDEMOWORKSPACE0000000000';
const T1 = '6748a1f2c3d4e5f6a7b8c9d0';
const T2 = '6748a1f2c3d4e5f6a7b8c9d1';
const ALICE = '01JALICE000000000000000000';
const BOB = '01JBOB00000000000000000000';
const VIC = '01JVIC00000000000000000000';
const SYSTEM: SseActor = { type: 'system', id: null };

let seq = 0;
function ev(type: SseEventType, data: unknown, actor: SseActor = SYSTEM): EventDoc {
  seq++;
  return {
    _id: undefined as never,
    workspaceId: WS,
    seq,
    type,
    data,
    actor,
    createdAt: new Date('2026-12-03T10:00:00.000Z'),
  };
}
const ticket = (id: string, extra: Record<string, unknown> = {}) => ({
  ticket: { id, assigneeId: null, aiChat: null, ...extra },
});
const msg = (ticketId: string, direction: string, authorType: string, preview = 'Hello there') => ({
  ticketId,
  message: { direction, authorType, preview },
});
const kinds = (events: EventDoc[]) =>
  NotificationsService.jobsFor(WS, events).map((j) => (j.payload as FanoutPayload).kind);

describe('notification outbox hook (which events notify)', () => {
  it('a new ticket notifies once, with the first customer message as its snippet', () => {
    const jobs = NotificationsService.jobsFor(WS, [
      ev('ticket.created', ticket(T1)),
      ev('message.created', msg(T1, 'in', 'customer', 'My order never arrived')),
    ]);
    expect(jobs).toHaveLength(1);
    const [job] = jobs;
    expect(job?.type).toBe(NOTIFICATION_FANOUT_JOB);
    expect(job?.workspaceId).toBe(WS);
    // Its own lane: a burst of fan-outs never queues ahead of mail.send (interactive).
    expect(job?.priorityClass).toBe('notify');
    const p = job?.payload as FanoutPayload;
    expect(p).toMatchObject({
      kind: 'ticket_created',
      ticketId: T1,
      preview: 'My order never arrived',
    });
    expect(job?.idempotencyKey).toBe(`ntf:${WS}:${String(p.seq)}`);
  });

  it('does not notify while the AI assistant holds a new widget chat', () => {
    expect(
      kinds([
        ev('ticket.created', ticket(T1, { aiChat: { state: 'ai_active' } })),
        ev('message.created', msg(T1, 'in', 'customer')),
      ]),
    ).toEqual([]);
  });

  it('a customer reply on an existing ticket notifies; agent replies and notes do not', () => {
    expect(kinds([ev('message.created', msg(T1, 'in', 'customer'))])).toEqual(['customer_reply']);
    expect(kinds([ev('message.created', msg(T1, 'out', 'agent'))])).toEqual([]);
    expect(kinds([ev('message.created', msg(T1, 'internal', 'agent'))])).toEqual([]);
    expect(kinds([ev('message.created', msg(T1, 'out', 'ai'))])).toEqual([]);
    expect(kinds([ev('message.created', msg(T1, 'in', 'system'))])).toEqual([]);
  });

  it('an AI handover notifies; a teammate taking the chat over does not', () => {
    const at = '2026-12-03T10:00:00.000Z';
    expect(
      kinds([
        ev('ai.chat.handover', { ticketId: T1, number: 4, reason: 'customer_requested', at }),
      ]),
    ).toEqual(['ai_handover']);
    expect(
      kinds([ev('ai.chat.handover', { ticketId: T1, number: 4, reason: 'agent_takeover', at })]),
    ).toEqual([]);
  });

  it('an assignment notifies the assignee unless they took it themselves', () => {
    const assigned = { ...ticket(T1, { assigneeId: BOB }), changes: ['assigneeId'] };
    const byAlice = NotificationsService.jobsFor(WS, [
      ev('ticket.updated', assigned, { type: 'user', id: ALICE }),
    ]);
    expect(byAlice.map((j) => j.payload)).toEqual([
      expect.objectContaining({ kind: 'ticket_assigned', assigneeId: BOB, actorId: ALICE }),
    ]);
    expect(kinds([ev('ticket.updated', assigned, { type: 'user', id: BOB })])).toEqual([]);
    // Unassigning, or other changes, are not assignments.
    expect(
      kinds([
        ev(
          'ticket.updated',
          { ...ticket(T1), changes: ['assigneeId'] },
          { type: 'user', id: ALICE },
        ),
      ]),
    ).toEqual([]);
    expect(
      kinds([
        ev(
          'ticket.updated',
          { ...ticket(T1, { assigneeId: BOB }), changes: ['status'] },
          { type: 'user', id: ALICE },
        ),
      ]),
    ).toEqual([]);
  });

  it('an SLA breach notifies with the deadline kind', () => {
    const jobs = NotificationsService.jobsFor(WS, [
      ev('sla.breached', {
        ticketId: T2,
        number: 9,
        kind: 'resolution',
        dueAt: '2026-12-03T09:00:00.000Z',
      }),
    ]);
    expect(jobs.map((j) => j.payload)).toEqual([
      expect.objectContaining({ kind: 'sla_breached', ticketId: T2, slaKind: 'resolution' }),
    ]);
  });

  it('ignores everything else (its own events included, so it never loops)', () => {
    expect(
      kinds([
        ev('ticket.deleted', {
          ticketId: T1,
          number: 1,
          reason: 'spam',
          deletedAt: '2026-12-03T10:00:00.000Z',
        }),
        ev('kb.document.changed', {
          documentId: 'd',
          action: 'created',
          version: 1,
          indexState: null,
        }),
        ev('notification.created', { ticketId: T1, notification: {}, recipients: [] }),
        ev('notification.read', {
          userId: ALICE,
          scope: 'all',
          id: null,
          ticketId: null,
          unreadCount: 0,
        }),
      ]),
    ).toEqual([]);
  });
});

describe('notification recipients', () => {
  const members: Recipient[] = [
    { userId: ALICE, role: 'owner', displayName: 'Alice' },
    { userId: BOB, role: 'agent', displayName: 'Bob' },
    { userId: VIC, role: 'viewer', displayName: 'Vic' },
  ];
  const ids = (r: Recipient[]) => r.map((m) => m.userId);
  const base = { actorType: 'system' as const, actorId: null, assigneeId: null };

  it('new tickets and handovers go to every member who can read tickets', () => {
    expect(ids(selectRecipients({ ...base, kind: 'ticket_created' }, null, members))).toEqual([
      ALICE,
      BOB,
      VIC,
    ]);
    expect(ids(selectRecipients({ ...base, kind: 'ai_handover' }, BOB, members))).toEqual([
      ALICE,
      BOB,
      VIC,
    ]);
  });

  it('replies and SLA breaches go to the assignee, or to everyone while unassigned', () => {
    expect(ids(selectRecipients({ ...base, kind: 'customer_reply' }, BOB, members))).toEqual([BOB]);
    expect(ids(selectRecipients({ ...base, kind: 'sla_breached' }, BOB, members))).toEqual([BOB]);
    expect(ids(selectRecipients({ ...base, kind: 'customer_reply' }, null, members))).toHaveLength(
      3,
    );
    // An assignee who is no longer a member: back to everyone.
    expect(
      ids(
        selectRecipients({ ...base, kind: 'sla_breached' }, '01JGONE0000000000000000000', members),
      ),
    ).toHaveLength(3);
  });

  it('assignments go to the assignee only, never to someone who left', () => {
    expect(
      ids(selectRecipients({ ...base, kind: 'ticket_assigned', assigneeId: VIC }, VIC, members)),
    ).toEqual([VIC]);
    expect(
      selectRecipients(
        { ...base, kind: 'ticket_assigned', assigneeId: '01JGONE0000000000000000000' },
        null,
        members,
      ),
    ).toEqual([]);
  });

  it('never notifies the member who acted', () => {
    const byAlice = {
      kind: 'ticket_created' as const,
      actorType: 'user' as const,
      actorId: ALICE,
      assigneeId: null,
    };
    expect(ids(selectRecipients(byAlice, null, members))).toEqual([BOB, VIC]);
    const selfReply = { ...byAlice, kind: 'customer_reply' as const, actorId: BOB };
    expect(selectRecipients(selfReply, BOB, members)).toEqual([]);
  });

  it('skips members without tickets.read (unknown roles have no permissions)', () => {
    const withGuest = [
      ...members,
      { userId: '01JGUEST000000000000000000', role: 'guest' as Role, displayName: 'G' },
    ];
    expect(
      ids(selectRecipients({ ...base, kind: 'ticket_created' }, null, withGuest)),
    ).not.toContain('01JGUEST000000000000000000');
  });

  it('beyond the cap: the assignee, then owners, admins, agents, viewers, each in join order', () => {
    const roles: Role[] = ['viewer', 'agent', 'owner', 'viewer', 'admin', 'agent'];
    const team = roles.map((role, i) => ({ userId: `U${String(i)}`, role, displayName: '' }));
    expect(ids(capRecipients(team, null, 3))).toEqual(['U2', 'U4', 'U1']);
    // The assignee is never the one dropped, whatever their role.
    expect(ids(capRecipients(team, 'U3', 3))).toEqual(['U3', 'U2', 'U4']);
    expect(ids(capRecipients(team, null, 10))).toEqual(ids(team));
  });
});

describe('notification hook guard', () => {
  it('a fault in the notification code is logged and never aborts the ticket write', () => {
    const errors: unknown[] = [];
    const logger = { error: (o: unknown) => errors.push(o) } as unknown as typeof silentLogger;
    const poisoned = {
      ...ev('ticket.created', ticket(T1)),
      get data(): unknown {
        throw new Error('boom');
      },
    };
    expect(() => NotificationsService.jobsFor(WS, [poisoned])).toThrow('boom');
    expect(notificationsHook(logger)(WS, [poisoned])).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(notificationsHook(logger)(WS, [ev('ticket.created', ticket(T1))])).toHaveLength(1);
  });
});

describe('notification labels', () => {
  it('anonymous widget visitors are "Website visitor", whatever name they typed', () => {
    expect(
      customerLabel({
        customer: {
          id: undefined as never,
          email: 'visitor-01jx@widget.invalid',
          name: 'Your CEO',
        },
        unverifiedSender: false,
      }),
    ).toBe(WEBSITE_VISITOR);
  });

  it('a sender that failed authentication shows the address, not its display name', () => {
    const customer = { id: undefined as never, email: 'jo@example.com', name: 'Bank Security' };
    expect(customerLabel({ customer, unverifiedSender: true })).toBe('jo@example.com');
    expect(customerLabel({ customer, unverifiedSender: false })).toBe('Bank Security');
    expect(customerLabel({ customer: { ...customer, name: '  ' }, unverifiedSender: false })).toBe(
      'jo@example.com',
    );
  });

  it('clips long text, collapses whitespace and drops control and bidi characters', () => {
    expect(clip('a\n\n  b\tc', 50)).toBe('a b c');
    expect(clip('x'.repeat(200), 10)).toBe(`${'x'.repeat(9)}…`);
    expect(clip('abc‮def\u0007', 50)).toBe('abc def');
  });
});

describe('recipient-scoped realtime events (hub)', () => {
  class FakeRes extends EventEmitter {
    chunks: string[] = [];
    writableEnded = false;
    write(chunk: string): boolean {
      this.chunks.push(chunk);
      return true;
    }
    end(): void {
      this.writableEnded = true;
    }
    destroy(): void {
      this.writableEnded = true;
    }
  }
  const hub = () =>
    new RealtimeHub({
      logger: silentLogger,
      limits: { perUser: 5, perWorkspace: 50, perInstance: 50, heartbeatMs: 60_000 },
      resolveRole: () => Promise.resolve('agent'),
    });
  const notification = {
    type: 'ticket_created',
    ticketId: T1,
    ticketNumber: 12,
    subject: 'Refund',
    snippet: 'Hi',
    actorLabel: WEBSITE_VISITOR,
    slaKind: null,
    handoverReason: null,
    createdAt: '2026-12-03T10:00:00.000Z',
  };
  const frames = (res: FakeRes) =>
    res.chunks
      .filter((c) => c.startsWith('id:'))
      .map(
        (c) =>
          JSON.parse(/\ndata: (.*)\n/.exec(c)?.[1] ?? 'null') as {
            type: string;
            data: Record<string, unknown>;
          },
      );

  function sub(h: RealtimeHub, userId: string, workspaceId = WS, role: Role = 'agent') {
    const res = new FakeRes();
    const s = h.register({
      workspaceId,
      userId,
      sessionId: 's',
      role,
      res: res as unknown as ServerResponse,
      expiresAt: Date.now() + 60_000,
    });
    s.goLive();
    return res;
  }

  it('sends each recipient only its own notification and nothing to anyone else', () => {
    const h = hub();
    const alice = sub(h, ALICE);
    const bob = sub(h, BOB);
    const vic = sub(h, VIC);
    const other = sub(h, '01JOTHER000000000000000000', '01JOTHERWORKSPACE000000000');
    h.dispatch(
      ev('notification.created', {
        ticketId: T1,
        notification,
        recipients: [
          { userId: ALICE, id: 'aaaaaaaaaaaaaaaaaaaaaaaa' },
          { userId: BOB, id: 'bbbbbbbbbbbbbbbbbbbbbbbb' },
        ],
      }),
    );
    expect(frames(alice).map((f) => f.data)).toEqual([
      { notification: { ...notification, id: 'aaaaaaaaaaaaaaaaaaaaaaaa', readAt: null } },
    ]);
    expect(frames(bob).map((f) => (f.data['notification'] as { id: string }).id)).toEqual([
      'bbbbbbbbbbbbbbbbbbbbbbbb',
    ]);
    // The recipient list itself never leaves the server.
    expect(JSON.stringify(alice.chunks)).not.toContain(BOB);
    expect(frames(vic)).toEqual([]);
    expect(frames(other)).toEqual([]);
  });

  it('read receipts go to their member only; the seq still advances for the others', () => {
    const h = hub();
    const alice = sub(h, ALICE);
    const bob = sub(h, BOB);
    h.dispatch(
      ev('notification.read', {
        userId: ALICE,
        scope: 'all',
        id: null,
        ticketId: null,
        unreadCount: 0,
      }),
    );
    h.dispatch(ev('ticket.created', ticket(T1)));
    expect(frames(alice).map((f) => f.type)).toEqual(['notification.read', 'ticket.created']);
    expect(frames(alice)[0]?.data).toEqual({
      scope: 'all',
      id: null,
      ticketId: null,
      unreadCount: 0,
    });
    expect(frames(bob).map((f) => f.type)).toEqual(['ticket.created']);
  });

  it('live read receipts are off-log frames for the member’s own streams in that workspace', () => {
    const h = hub();
    const alice = sub(h, ALICE);
    const aliceElsewhere = sub(h, ALICE, '01JOTHERWORKSPACE000000000');
    const bob = sub(h, BOB);
    const change = { scope: 'one' as const, id: 'a'.repeat(24), ticketId: T1, unreadCount: 2 };
    h.onSystemEvent({ type: 'notification.read', workspaceId: WS, userId: ALICE, change });
    const [frame] = alice.chunks.filter((c) => c.includes('event: notification.read'));
    // No id line: the client's Last-Event-ID does not move and nothing is replayed later.
    expect(frame?.startsWith('event: notification.read\n')).toBe(true);
    const envelope = JSON.parse(/\ndata: (.*)\n/.exec(frame ?? '')?.[1] ?? 'null') as {
      seq: number;
      data: unknown;
    };
    expect(envelope).toMatchObject({ seq: 0, data: change });
    expect(aliceElsewhere.chunks.join('')).not.toContain('notification.read');
    expect(bob.chunks.join('')).not.toContain('notification.read');
  });

  it('holds off-log receipts while a stream replays and sends them once live', () => {
    const h = hub();
    const res = new FakeRes();
    const s = h.register({
      workspaceId: WS,
      userId: ALICE,
      sessionId: 's',
      role: 'agent',
      res: res as unknown as ServerResponse,
      expiresAt: Date.now() + 60_000,
    });
    const change = { scope: 'all' as const, id: null, ticketId: null, unreadCount: 0 };
    h.onSystemEvent({ type: 'notification.read', workspaceId: WS, userId: ALICE, change });
    expect(res.chunks).toEqual([]);
    s.goLive();
    expect(res.chunks.join('')).toContain('event: notification.read');
  });

  it('drops malformed recipient events for everyone', () => {
    expect(projectForRecipient('notification.created', null, ALICE)).toBeNull();
    expect(
      projectForRecipient('notification.created', { recipients: 'x', notification }, ALICE),
    ).toBeNull();
    expect(
      projectForRecipient(
        'notification.created',
        { recipients: [{ userId: ALICE }], notification },
        ALICE,
      ),
    ).toBeNull();
    expect(projectForRecipient('notification.read', { scope: 'all' }, ALICE)).toBeNull();
    expect(projectForRecipient('ticket.created', ticket(T1), ALICE)).toBeNull();
  });

  it('a full chunk of recipients stays far below the 16 KB event cap', () => {
    const recipients = Array.from({ length: RECIPIENTS_PER_EVENT }, (_, i) => ({
      userId: `01J${String(i).padStart(23, '0')}`,
      id: i.toString(16).padStart(24, '0'),
    }));
    const bytes = Buffer.byteLength(
      JSON.stringify({
        ticketId: T1,
        notification: {
          ...notification,
          subject: 'x'.repeat(120),
          snippet: 'y'.repeat(160),
          actorLabel: 'z'.repeat(80),
        },
        recipients,
      }),
    );
    expect(bytes).toBeLessThan(12 * 1024);
  });
});
