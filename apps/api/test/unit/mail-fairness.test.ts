import { describe, expect, it } from 'vitest';
import {
  accountReplyCap,
  DEFAULT_MAIL_LIMITS,
  GuardedMailer,
  MailQuotaError,
  type SenderReputation,
} from '../../src/infra/mail/guarded-mailer.js';
import type { MailMessage } from '../../src/infra/mail/mailer.js';
import { MemoryQuotaStore } from '../../src/infra/quota/quota-store.js';
import { silentLogger } from '../helpers/test-app.js';

/**
 * Phase 3 final check FC-M1: the reviewer's sybil probes against production limits. A guaranteed
 * per-workspace floor, a reputation-scaled per-account cap, fair shares of the burst pool and the
 * operator kill switch.
 */

const aged = (verifiedCustomers30d: number, accountAgeDays = 8): SenderReputation => ({
  established: true,
  accountAgeDays,
  verifiedCustomers30d,
  verifiedDomains30d: verifiedCustomers30d,
  bounceRate: 0,
});

let rcpt = 0;
function reply(over: Partial<MailMessage>): MailMessage {
  return {
    to: `c${String(++rcpt)}@customers.example`,
    subject: 's',
    text: 't',
    html: 'h',
    tag: 'ticket_reply',
    ...over,
  };
}

async function count(guard: GuardedMailer, msgs: MailMessage[]): Promise<number> {
  let ok = 0;
  for (const m of msgs) {
    try {
      await guard.send(m);
      ok++;
    } catch (err) {
      if (!(err instanceof MailQuotaError)) throw err;
    }
  }
  return ok;
}

const guard = (pauses?: ConstructorParameters<typeof GuardedMailer>[4]) =>
  new GuardedMailer(
    { send: () => Promise.resolve() },
    new MemoryQuotaStore(),
    DEFAULT_MAIL_LIMITS,
    silentLogger,
    pauses,
  );

describe('outbound mail fairness (FC-M1)', () => {
  it('aged workspaces of many accounts cannot drain replies: established tenants keep their floor', async () => {
    const g = guard();
    // Reviewer probe RH1b, scaled up: 10 accounts x 2 workspaces older than 7 days, DKIM-verified
    // inbound from their own domains, each trying to send 200 replies.
    const attack: MailMessage[] = [];
    for (let a = 0; a < 10; a++) {
      for (let w = 0; w < 2; w++) {
        for (let i = 0; i < 200; i++) {
          attack.push(
            reply({
              workspaceId: `ATK${String(a)}W${String(w)}`,
              accountId: `ATK${String(a)}`,
              senderUserId: `ATK${String(a)}`,
              reputation: aged(30),
            }),
          );
        }
      }
    }
    const drained = await count(g, attack);
    // Accounts younger than 30 days never reach the floor: at most the burst pool (100).
    expect(drained).toBeLessThanOrEqual(100);
    // Every established tenant (30+ day account, verified customers) still sends its floor
    // today: the established floor pool (80) holds 16 floors of 5 that bursts never touch.
    const floors =
      ((DEFAULT_MAIL_LIMITS.replyFloorPool ?? 0) - (DEFAULT_MAIL_LIMITS.replyYoungFloorPool ?? 0)) /
      (DEFAULT_MAIL_LIMITS.replyFloorPerWorkspaceDay ?? 1);
    expect(floors).toBe(16);
    for (let t = 0; t < floors; t++) {
      const sent = await count(
        g,
        Array.from({ length: 5 }, () =>
          reply({
            workspaceId: `LEGIT${String(t)}`,
            accountId: `LEGIT${String(t)}`,
            senderUserId: `LEGIT${String(t)}`,
            reputation: aged(3, 400),
          }),
        ),
      );
      expect(sent, `tenant ${String(t)}`).toBe(5);
    }
  });

  it('three aged accounts (the reviewer probe) take at most a fair share, not the whole pool', async () => {
    const g = guard();
    const attack: MailMessage[] = [];
    for (let a = 0; a < 3; a++) {
      for (let w = 0; w < 2; w++) {
        for (let i = 0; i < 300; i++) {
          attack.push(
            reply({
              workspaceId: `A${String(a)}W${String(w)}`,
              accountId: `A${String(a)}`,
              reputation: aged(30),
            }),
          );
        }
      }
    }
    const drained = await count(g, attack);
    // Accounts younger than 30 days: no floor, account cap 30 each = 90 of the 200 reply slots.
    expect(drained).toBe(90);
    // Burst capacity is left for everyone else (another tenant without verified customers yet).
    expect(
      await count(g, [
        reply({ workspaceId: 'NEWCO', accountId: 'NEWCO', reputation: aged(0, 400) }),
      ]),
    ).toBe(1);
  });

  it('sybils cannot empty the young pool for genuinely new tenants (young floor)', async () => {
    const g = guard();
    const attack: MailMessage[] = [];
    // Four verified sybil accounts with verified customers of their own: at 4 young-floor
    // replies per account (FC2-L1) they cannot empty the 20-reply young floor; five can, which
    // ADR-0018 records along with the alert and the kill switch.
    for (let a = 0; a < 4; a++) {
      for (let i = 0; i < 50; i++) {
        attack.push(
          reply({
            workspaceId: `Y${String(a)}W${String(i % 5)}`, // five workspaces each (reviewer probe Y)
            accountId: `Y${String(a)}`,
            workspaceYoung: true,
            reputation: { ...aged(5, 1), established: false },
          }),
        );
      }
    }
    await count(g, attack);
    // A new tenant answering its first real (verified) customer still gets its young floor.
    const sent = await count(
      g,
      Array.from({ length: 3 }, () =>
        reply({
          workspaceId: 'FRESH',
          accountId: 'FRESH',
          workspaceYoung: true,
          reputation: { ...aged(1, 0), established: false },
        }),
      ),
    );
    expect(sent).toBeGreaterThanOrEqual(2);
  });

  it('scales the per-account cap with reputation', () => {
    expect(accountReplyCap(30, undefined)).toBe(30);
    expect(accountReplyCap(30, aged(50, 10))).toBe(30); // account younger than 30 days
    expect(accountReplyCap(30, aged(10, 90))).toBe(50);
    expect(accountReplyCap(30, aged(500, 90))).toBe(60); // bonus capped at +30
    // The bonus counts distinct customer domains, not addresses minted on one DKIM domain.
    expect(accountReplyCap(30, { ...aged(35, 90), verifiedDomains30d: 1 })).toBe(32);
    expect(accountReplyCap(30, { ...aged(10, 90), bounceRate: 0.2 })).toBe(25); // bounces halve it
  });

  it('the operator kill switch defers replies; account mail continues unless included', async () => {
    let paused: { scope: 'global' | 'workspace'; target?: string; account: boolean } | null = {
      scope: 'workspace',
      target: 'WS1',
      account: false,
    };
    const g = guard({
      isPaused: (q) =>
        Promise.resolve(
          paused !== null &&
            (!q.accountMail || paused.account) &&
            (paused.scope === 'global' || paused.target === q.workspaceId),
        ),
    });
    await expect(g.send(reply({ workspaceId: 'WS1' }))).rejects.toMatchObject({ quota: 'paused' });
    await expect(g.send(reply({ workspaceId: 'WS2' }))).resolves.toBeUndefined();
    paused = { scope: 'global', account: false };
    await expect(g.send(reply({ workspaceId: 'WS2' }))).rejects.toMatchObject({ quota: 'paused' });
    const verify = {
      to: 'u@x.example',
      subject: 's',
      text: 't',
      html: 'h',
      tag: 'reset_password' as const,
    };
    await expect(g.send(verify)).resolves.toBeUndefined();
    paused = { scope: 'global', account: true };
    await expect(g.send({ ...verify, to: 'v@x.example' })).rejects.toMatchObject({
      quota: 'paused',
    });
    paused = null;
    await expect(g.send(reply({ workspaceId: 'WS1' }))).resolves.toBeUndefined();
  });
});
