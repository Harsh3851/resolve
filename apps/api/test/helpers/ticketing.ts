import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { channelWithSecretsResponseSchema, ticketSchema, type Ticket } from '@resolve/shared';
import request from 'supertest';
import { ManualClock } from '../../src/infra/clock.js';
import { op } from '../../src/infra/mongo/trusted.js';
import { runAsSystem } from '../../src/infra/tenancy/context.js';
import type { TicketingComposeOptions } from '../../src/modules/tickets/compose.js';
import {
  API,
  bearer,
  readOutbox,
  startInstance,
  type Instance,
  type OutboxEntry,
  type Stores,
  type TestUser,
} from './api-harness.js';

export const TEST_INBOX = 'resolve.support.demo@gmail.com';
/** 32-byte test key (never used outside tests). */
export const TEST_ENCRYPTION_KEY = `t1:${Buffer.alloc(32, 7).toString('base64')}`;

export interface TicketingInstance extends Instance {
  clock: ManualClock;
}

/** An API instance with a manual clock, a fast job runner and the shared test inbox. */
export function startTicketingInstance(
  stores: Stores,
  opts: { ticketing?: TicketingComposeOptions; clock?: ManualClock } & Parameters<
    typeof startInstance
  >[1] = {},
): TicketingInstance {
  const clock = opts.clock ?? new ManualClock();
  const { ticketing, ...rest } = opts;
  const inst = startInstance(stores, {
    // Suites share one quota store; raise the reply caps so files do not exhaust them for each other.
    mailLimits: {
      perClass: { ticket_reply: { perRecipientHour: 10_000, perRecipientDay: 10_000 } },
    },
    ...rest,
    ticketing: {
      clock,
      encryptionKeys: [{ kid: 't1', key: Buffer.alloc(32, 7) }],
      mailRetry: { baseMs: 1_000, capMs: 2_000 },
      runnerOptions: { pollMs: 25, concurrency: 4 },
      sseReconnectsPerMinute: 10_000,
      ...ticketing,
      config: {
        inboundAddress: TEST_INBOX,
        messageIdDomain: 'resolve.test',
        mailMaxAttempts: 3,
        ...ticketing?.config,
      },
    },
  });
  return { ...inst, clock };
}

/**
 * A clock for a second instance whose jobs `other` must not run (its mailer differs, say).
 * Instances on the same stores poll one job queue, and a runner claims a job once its own clock
 * reaches the job's `runAt`. Starting at the wall clock is not enough: tests advance the shared
 * instance's clock, and when the tests before run faster than those advances it is ahead of the
 * wall clock, so its runner sometimes claims the job first. A clock that starts after the other
 * one keeps this instance's jobs out of its reach, as long as the other clock is not moved while
 * this instance runs.
 */
export function clockAfter(other: TicketingInstance): ManualClock {
  return new ManualClock(Math.max(Date.now(), other.clock.now().getTime() + 1));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Waits until no ticketing job is due or running (jobs run on the instance's runner). A
 * transient failure of a mail or audit job (e.g. a lock timeout on a loaded machine) leaves a
 * retry scheduled in the future; by default the manual clock is moved to it, because the
 * contract is eventual delivery. Tests of the retry path itself pass `followRetries: false`.
 */
export async function settleJobs(
  inst: TicketingInstance,
  opts: { timeoutMs?: number; followRetries?: boolean } = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const { queue, runner } = inst.api.ticketing;
  const types = ['mail.send', 'sla.check', 'audit.record', 'imap.poll'];
  const started = Date.now();
  for (;;) {
    await runner.idle();
    const busy = await runAsSystem('test: settle jobs', () =>
      queue.model.countDocuments({
        type: op({ $in: types }),
        $or: [{ status: 'queued', runAt: op({ $lte: inst.clock.now() }) }, { status: 'running' }],
      }),
    );
    if (busy === 0) {
      await runner.idle();
      if (opts.followRetries === false) return;
      const retry = await runAsSystem('test: pending retries', () =>
        queue.model
          .findOne({
            type: op({ $in: ['mail.send', 'audit.record'] }),
            status: 'queued',
            attempts: op({ $gt: 0 }),
          })
          .sort({ runAt: 1 })
          .lean(),
      );
      if (!retry) return;
      inst.clock.set(Math.max(inst.clock.now().getTime(), retry.runAt.getTime()));
      continue;
    }
    if (Date.now() - started > timeoutMs)
      throw new Error(`jobs did not settle (${String(busy)} busy)`);
    await sleep(20);
  }
}

export async function createTicket(
  inst: Instance,
  user: TestUser | { accessToken: string; workspaceId: string },
  overrides: Record<string, unknown> = {},
  workspaceId = user.workspaceId,
): Promise<Ticket> {
  const res = await request(inst.app)
    .post(`${API}/workspaces/${workspaceId}/tickets`)
    .set(bearer(user.accessToken))
    .send({
      subject: 'Order arrived damaged',
      customer: { email: 'customer@example.com', name: 'Casey Customer' },
      text: 'The box was crushed.',
      ...overrides,
    });
  if (res.status !== 201) throw new Error(`create ticket: ${String(res.status)} ${res.text}`);
  return ticketSchema.parse(res.body);
}

export interface CreatedChannel {
  id: string;
  addressKey: string;
  address: string | null;
  webhookUrl: string | null;
  routeKey: string | null;
  basicAuth: { username: string; password: string } | null;
}

export async function createChannel(
  inst: Instance,
  owner: TestUser,
  body: Record<string, unknown> = {},
): Promise<CreatedChannel> {
  const res = await request(inst.app)
    .post(`${API}/workspaces/${owner.workspaceId}/channels`)
    .set(bearer(owner.accessToken))
    .send({ name: 'Support', ...body });
  if (res.status !== 201) throw new Error(`create channel: ${String(res.status)} ${res.text}`);
  const parsed = channelWithSecretsResponseSchema.parse(res.body);
  const url = parsed.secrets.webhookUrl;
  return {
    id: parsed.channel.id,
    addressKey: parsed.channel.addressKey,
    address: parsed.channel.address,
    webhookUrl: url,
    routeKey: url ? (url.split('/').at(-1) ?? null) : null,
    basicAuth: parsed.secrets.basicAuth,
  };
}

export function ticketMails(inst: Instance, to?: string): OutboxEntry[] {
  return readOutbox(inst.outbox).filter(
    (m) => m.tag === 'ticket_reply' && (to === undefined || m.to === to),
  );
}

// ------------------------------------------------------------------ SSE client

export interface SseFrame {
  id: string | null;
  event: string;
  data: string;
}

export interface SseStream {
  status: number;
  frames: SseFrame[];
  comments: string[];
  closed: Promise<void>;
  isClosed(): boolean;
  /** Domain events only (no ready/reset), parsed. */
  events(): { seq: number; type: string; data: Record<string, unknown> }[];
  waitFor(pred: (frames: SseFrame[]) => boolean, timeoutMs?: number): Promise<void>;
  close(): void;
  lastId(): string | null;
  body: string;
}

export function listen(inst: Instance): Promise<{ server: Server; base: string }> {
  return new Promise((resolve) => {
    const server = inst.app.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ server, base: `http://127.0.0.1:${String(port)}` });
    });
  });
}

/** Opens a fetch-based SSE stream (like apps/web's client) and parses frames as they arrive. */
export async function openSse(
  base: string,
  workspaceId: string,
  token: string | null,
  lastEventId?: string | null,
): Promise<SseStream> {
  const controller = new AbortController();
  const headers: Record<string, string> = { Accept: 'text/event-stream' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  if (lastEventId !== undefined && lastEventId !== null) headers['Last-Event-ID'] = lastEventId;
  const res = await fetch(`${base}${API}/workspaces/${workspaceId}/events`, {
    headers,
    signal: controller.signal,
  });
  const frames: SseFrame[] = [];
  const comments: string[] = [];
  let closed = false;
  let body = '';
  let resolveClosed: () => void = () => undefined;
  const closedPromise = new Promise<void>((r) => (resolveClosed = r));
  const ok = res.headers.get('content-type')?.includes('text/event-stream') ?? false;
  if (!ok || !res.body) {
    body = await res.text();
    closed = true;
    resolveClosed();
  } else {
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    void (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += value;
          let idx: number;
          while ((idx = buffer.indexOf('\n\n')) >= 0) {
            const block = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            const frame: SseFrame = { id: null, event: 'message', data: '' };
            let isFrame = false;
            for (const line of block.split('\n')) {
              if (line.startsWith(':')) comments.push(line.slice(1).trim());
              else if (line.startsWith('id: ')) {
                frame.id = line.slice(4);
                isFrame = true;
              } else if (line.startsWith('event: ')) {
                frame.event = line.slice(7);
                isFrame = true;
              } else if (line.startsWith('data: ')) {
                frame.data += line.slice(6);
                isFrame = true;
              }
            }
            if (isFrame) frames.push(frame);
          }
        }
      } catch {
        // aborted
      } finally {
        closed = true;
        resolveClosed();
      }
    })();
  }
  const stream: SseStream = {
    status: res.status,
    frames,
    comments,
    closed: closedPromise,
    body,
    isClosed: () => closed,
    events: () =>
      frames
        .filter((f) => f.event !== 'ready' && f.event !== 'reset')
        .map(
          (f) => JSON.parse(f.data) as { seq: number; type: string; data: Record<string, unknown> },
        ),
    async waitFor(pred, timeoutMs = 5_000) {
      const started = Date.now();
      while (!pred(frames)) {
        if (Date.now() - started > timeoutMs) {
          throw new Error(
            `SSE condition not met; frames: ${frames.map((f) => `${f.event}#${String(f.id)}`).join(',')}`,
          );
        }
        await sleep(15);
      }
    },
    close: () => {
      controller.abort();
    },
    lastId: () => [...frames].reverse().find((f) => f.id !== null)?.id ?? null,
  };
  return stream;
}
