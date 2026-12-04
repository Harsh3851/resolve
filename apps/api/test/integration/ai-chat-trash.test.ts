/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return -- supertest response bodies are untyped JSON; each value is asserted with expect() */
import { AI_ANSWERS_CONFIRMATION_VERSION } from '@resolve/shared';
import mongoose from 'mongoose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ticketingModels } from '../../src/infra/mongo/models/ticketing.js';
import { runAsSystem, runInTenant, toWorkspaceId } from '../../src/infra/tenancy/context.js';
import { findStaleChats } from '../../src/modules/ai/system-repository.js';
import { computeAiChat } from '../../src/modules/analytics/rollup.js';
import { ticketsRepository } from '../../src/modules/tickets/repository.js';
import {
  API,
  bearer,
  createUser,
  eventually,
  resetDatabase,
  startStores,
  stopStores,
  type Stores,
  type TestUser,
} from '../helpers/api-harness.js';
import {
  chatJson,
  enableAi,
  isChat,
  judgeAll,
  resetAiTables,
  result,
  settleAi,
  startAiInstance,
  triageJson,
  type AiInstance,
} from '../helpers/ai-harness.js';

/**
 * AI-first widget chats (ADR-0019) meet the ticket trash and attachments (T4): deleting a chat
 * the AI holds takes it over first (single and bulk), a restore brings back a chat people handle
 * (also one deleted while still AI-active), the sweep and the inbox AI counts never see trashed
 * chats, purge removes the turn log, and a visitor file hands an AI chat over (the AI never
 * reads files) or opens a classic chat.
 */

const SHOP = 'https://shop.example';
const MIB = 1024 * 1024;
let stores: Stores;
let inst: AiInstance;
let ipCounter = 0;
const nextIp = () => {
  ipCounter++;
  return `10.${String(Math.floor(ipCounter / 200) % 250)}.${String(ipCounter % 200)}.9`;
};

const REFUND_ARTICLE = `# Refunds

## Refund window

Annual plans can be refunded in full within 14 days of the first payment. Monthly plans are never refunded for the current month.`;

const ws = (u: TestUser) => `${API}/workspaces/${u.workspaceId}`;
const w = (path: string) => `${API}/widget${path}`;
const asVisitor = (token: string) => ({ Authorization: `Bearer ${token}`, Origin: SHOP });

let questionCounter = 0;
const q = () => `What is the refund window for annual plans? Chat ${String(++questionCounter)}`;

/** Bytes that start like a PNG (the sniffer reads the signature), padded to `size`. */
const png = (size = 200): Buffer =>
  Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.alloc(size - 8, 0x41),
  ]);

interface AiWorkspace {
  owner: TestUser;
  key: string;
}

async function aiWorkspace(): Promise<AiWorkspace> {
  const owner = await createUser(inst);
  await enableAi(inst, owner);
  const doc = await request(inst.app)
    .post(`${ws(owner)}/kb/documents`)
    .set(bearer(owner.accessToken))
    .send({ title: 'Refunds', body: REFUND_ARTICLE, status: 'published', visibility: 'public' });
  expect(doc.status).toBe(201);
  const docId = doc.body.document.id as string;
  await eventually(async () => {
    await settleAi(inst);
    const d = await request(inst.app)
      .get(`${ws(owner)}/kb/documents/${docId}`)
      .set(bearer(owner.accessToken));
    return d.body.index?.state === 'ready';
  }, 30_000);
  await request(inst.app)
    .put(`${ws(owner)}/ai/verified-documents/${docId}`)
    .set(bearer(owner.accessToken))
    .expect(200);
  const res = await request(inst.app)
    .patch(`${ws(owner)}/widget`)
    .set(bearer(owner.accessToken))
    .send({
      enabled: true,
      allowedOrigins: [SHOP],
      aiAnswers: { enabled: true, confirmationVersion: AI_ANSWERS_CONFIRMATION_VERSION },
    });
  expect(res.status, res.text).toBe(200);
  return { owner, key: res.body.publicKey as string };
}

async function visitor(key: string): Promise<string> {
  const res = await request(inst.app)
    .post(w('/sessions'))
    .set('Origin', SHOP)
    .set('X-Forwarded-For', nextIp())
    .send({ key });
  expect(res.status, res.text).toBe(201);
  return res.body.token as string;
}

async function say(token: string, text: string): Promise<any> {
  const res = await request(inst.app)
    .post(w('/messages'))
    .set(asVisitor(token))
    .set('X-Forwarded-For', nextIp())
    .send({ text });
  expect(res.status, res.text).toBe(201);
  await settleAi(inst);
  return res.body;
}

function upload(token: string, name: string, data: Buffer, text?: string) {
  const req = request(inst.app)
    .post(w('/attachments'))
    .set(asVisitor(token))
    .set('X-Forwarded-For', nextIp());
  if (text !== undefined) void req.field('text', text);
  return req.attach('file', data, { filename: name, contentType: 'image/png' });
}

async function thread(token: string): Promise<any> {
  const res = await request(inst.app).get(w('/conversation')).set(asVisitor(token));
  expect(res.status).toBe(200);
  return res.body;
}

/** An AI-active chat: the visitor asked a covered question and the AI answered. */
async function aiChat(ctx: AiWorkspace): Promise<{ token: string; id: string }> {
  const token = await visitor(ctx.key);
  await say(token, q());
  const body = await thread(token);
  expect(body.conversation.mode).toBe('ai');
  return { token, id: body.conversation.id as string };
}

const rawTicket = (id: string) =>
  runAsSystem('test: raw ticket', () =>
    ticketingModels(stores.mongo.connection)
      .tickets.findById(new mongoose.Types.ObjectId(id))
      .lean<any>()
      .exec(),
  );

const aiCounts = (owner: TestUser) =>
  runInTenant({ workspaceId: toWorkspaceId(owner.workspaceId) }, () =>
    ticketsRepository(stores.mongo.connection, owner.workspaceId).countAi(),
  );

async function auditActions(owner: TestUser): Promise<string[]> {
  await settleAi(inst);
  const res = await request(inst.app)
    .get(`${ws(owner)}/audit-logs?limit=100`)
    .set(bearer(owner.accessToken));
  expect(res.status).toBe(200);
  return res.body.entries.map((e: any) => e.action);
}

const chatCalls = () => inst.groq.calls('chat');

beforeAll(async () => {
  stores = await startStores();
  inst = startAiInstance(stores, {
    ai: { chatMinTopSimilarity: 0.35, chatTokensAvailable: () => Promise.resolve(true) },
    instance: {
      trustProxy: true,
      // Attachment content storage on (ADR-0022), with room to spare.
      storage: {
        limits: {
          tiers: { demo: 64 * MIB, unverified: 64 * MIB, verified: 64 * MIB },
          owner: 256 * MIB,
        },
        measure: () => Promise.resolve(0),
      },
      widget: { limits: { sessionsPerIpHour: 1_000, messagesPerVisitorMinute: 100 } },
    },
  });
  await resetDatabase(stores.db);
  await resetAiTables(stores);
});

afterAll(async () => {
  await inst.api.stop();
  await stopStores(stores);
});

beforeEach(() => {
  inst.groq.reset();
  inst.groq.fallback = (req) => result(isChat(req) ? chatJson({}, req) : triageJson());
  inst.groq.judge = (req) => judgeAll(req);
});

describe('deleting and restoring AI-held chats', () => {
  let ctx: AiWorkspace;
  beforeAll(async () => {
    ctx = await aiWorkspace();
  });

  it('a delete takes the chat over; the restore brings back a chat people handle', async () => {
    const { token, id } = await aiChat(ctx);
    const before = await aiCounts(ctx.owner);
    const del = await request(inst.app)
      .delete(`${ws(ctx.owner)}/tickets/${id}`)
      .set(bearer(ctx.owner.accessToken));
    expect(del.status, del.text).toBe(200);
    const trashed = await rawTicket(id);
    expect(trashed.deletedAt).toBeInstanceOf(Date);
    expect(trashed.aiChat).toMatchObject({
      state: 'handed_over',
      handover: { reason: 'agent_takeover', gate: 'agent' },
    });
    expect((await aiCounts(ctx.owner)).active).toBe(before.active - 1);
    expect(await auditActions(ctx.owner)).toEqual(
      expect.arrayContaining(['ticket.ai_takeover', 'ticket.deleted']),
    );

    const restored = await request(inst.app)
      .post(`${ws(ctx.owner)}/ticket-trash/${id}/restore`)
      .set(bearer(ctx.owner.accessToken));
    expect(restored.status, restored.text).toBe(200);
    expect(restored.body.aiChat).toMatchObject({
      state: 'handed_over',
      handoverReason: 'agent_takeover',
    });
    // The visitor has the conversation back, with the team: the AI never answers it again.
    const calls = chatCalls();
    await say(token, 'Are you still there?');
    const body = await thread(token);
    expect(body.conversation).toMatchObject({ id, mode: 'human' });
    expect(chatCalls()).toBe(calls);
    expect(body.messages.filter((m: any) => m.author === 'ai')).toHaveLength(1);
  });

  it('bulk delete takes every AI-held chat over first', async () => {
    const a = await aiChat(ctx);
    const b = await aiChat(ctx);
    const res = await request(inst.app)
      .post(`${ws(ctx.owner)}/tickets/bulk-delete`)
      .set(bearer(ctx.owner.accessToken))
      .send({ ticketIds: [a.id, b.id], reason: 'spam' });
    expect(res.status, res.text).toBe(200);
    for (const id of [a.id, b.id]) {
      expect((await rawTicket(id)).aiChat.state).toBe('handed_over');
    }
  });

  it('a chat trashed while still AI-active: not swept, not counted, restored with people', async () => {
    const { id } = await aiChat(ctx);
    const handed = await aiChat(ctx);
    // "Talk to a person": a handover no person has yet (counted in the inbox chip).
    const asked = await request(inst.app)
      .post(w('/handover'))
      .set(asVisitor(handed.token))
      .set('X-Forwarded-For', nextIp())
      .send({});
    expect(asked.status, asked.text).toBe(200);
    await settleAi(inst);
    const before = await aiCounts(ctx.owner);
    // As if deleted before deletion took chats over: straight into the trash, state untouched.
    const deletedAt = inst.clock.now();
    for (const t of [id, handed.id]) {
      await runAsSystem('test: legacy trash', () =>
        ticketingModels(stores.mongo.connection)
          .tickets.updateOne(
            { _id: new mongoose.Types.ObjectId(t) },
            { $set: { deletedAt, deletedBy: null, deleteReason: 'deleted' } },
          )
          .exec(),
      );
    }
    expect((await rawTicket(id)).aiChat.state).toBe('ai_active');
    const after = await aiCounts(ctx.owner);
    expect(after.active).toBe(before.active - 1);
    expect(after.handedOver).toBe(before.handedOver - 1);
    const stale = await findStaleChats(stores.mongo.connection, new Date(Date.now() + 3_600_000));
    expect(stale.map((s) => s.ticketId)).not.toContain(id);

    const restored = await request(inst.app)
      .post(`${ws(ctx.owner)}/ticket-trash/${id}/restore`)
      .set(bearer(ctx.owner.accessToken));
    expect(restored.status, restored.text).toBe(200);
    expect(restored.body.aiChat.state).toBe('handed_over');
  });

  // Review M1: only AI-active chats are taken over; a delete and restore leave an AI-resolved
  // or closed chat exactly as it was (no SLA started, no takeover tags or line).
  const kept = (t: any) => ({
    aiChat: t.aiChat,
    status: t.status,
    sla: t.sla,
    slaStartedAt: t.slaStartedAt ?? null,
    tags: t.tags,
    counts: t.counts,
  });

  async function resolvedChat(): Promise<{ token: string; id: string }> {
    const chat = await aiChat(ctx);
    const answer = (await thread(chat.token)).messages.find((m: any) => m.author === 'ai');
    const yes = await request(inst.app)
      .post(w('/feedback'))
      .set(asVisitor(chat.token))
      .set('X-Forwarded-For', nextIp())
      .send({ messageId: answer.id, helpful: true });
    expect(yes.status, yes.text).toBe(200);
    await settleAi(inst);
    expect((await rawTicket(chat.id)).aiChat.state).toBe('ai_resolved');
    return chat;
  }

  async function deleteAndRestore(id: string): Promise<any> {
    const del = await request(inst.app)
      .delete(`${ws(ctx.owner)}/tickets/${id}`)
      .set(bearer(ctx.owner.accessToken));
    expect(del.status, del.text).toBe(200);
    const trashed = await rawTicket(id);
    expect(trashed.deletedAt).toBeInstanceOf(Date);
    const restored = await request(inst.app)
      .post(`${ws(ctx.owner)}/ticket-trash/${id}/restore`)
      .set(bearer(ctx.owner.accessToken));
    expect(restored.status, restored.text).toBe(200);
    await settleAi(inst);
    return trashed;
  }

  it('an AI-resolved chat is deleted and restored as it was: resolved, no SLA, no takeover', async () => {
    const { id } = await resolvedChat();
    const before = await rawTicket(id);
    expect(before.status).toBe('resolved');
    const trashed = await deleteAndRestore(id);
    expect(kept(trashed)).toEqual(kept(before));
    const after = await rawTicket(id);
    expect(after.deletedAt ?? null).toBeNull();
    expect(kept(after)).toEqual(kept(before));
    expect(after.aiChat.state).toBe('ai_resolved');
  });

  it('a closed AI chat is deleted and restored as it was (never reopened or taken over)', async () => {
    const { id } = await resolvedChat();
    await runAsSystem('test: close', () =>
      ticketingModels(stores.mongo.connection)
        .tickets.updateOne(
          { _id: new mongoose.Types.ObjectId(id) },
          { $set: { status: 'closed', closedAt: inst.clock.now() } },
        )
        .exec(),
    );
    const before = await rawTicket(id);
    const trashed = await deleteAndRestore(id);
    expect(kept(trashed)).toEqual(kept(before));
    const after = await rawTicket(id);
    expect(kept(after)).toEqual(kept(before));
    expect(after).toMatchObject({ status: 'closed', aiChat: { state: 'ai_resolved' } });
  });

  it('a turn is never recorded for a trashed chat (an AI job that ran into a delete)', async () => {
    const { id } = await aiChat(ctx);
    const wsId = toWorkspaceId(ctx.owner.workspaceId);
    const turn: any = await runAsSystem('test: turn', () =>
      inst.api.ai.repo.m.chatTurns
        .findOne({ workspaceId: ctx.owner.workspaceId, ticketId: new mongoose.Types.ObjectId(id) })
        .lean()
        .exec(),
    );
    expect(turn).not.toBeNull();
    const record = () => {
      const { _id: _ignored, workspaceId: _ws, ...rest } = turn;
      return runInTenant({ workspaceId: wsId }, () =>
        inst.api.ai.repo.insertChatTurn(wsId, {
          ...rest,
          sourceMessageId: new mongoose.Types.ObjectId(),
          decision: 'superseded',
        }),
      );
    };
    // The guard, not idempotency: a fresh decision is recorded while the chat is live.
    expect(await record()).toBe(true);
    await request(inst.app)
      .delete(`${ws(ctx.owner)}/tickets/${id}`)
      .set(bearer(ctx.owner.accessToken))
      .expect(200);
    expect(await record()).toBe(false);
  });

  it('the AI chat rollup leaves a trashed chat and its turns out (review M2)', async () => {
    const { id } = await aiChat(ctx);
    const rollup = () =>
      runInTenant({ workspaceId: toWorkspaceId(ctx.owner.workspaceId) }, () =>
        computeAiChat(
          stores.mongo.connection,
          ctx.owner.workspaceId,
          new Date(0),
          new Date(Date.now() + 365 * 86_400_000),
        ),
      );
    const before = await rollup();
    expect(before.started).toBeGreaterThan(0);
    expect(before.answeredTurns).toBeGreaterThan(0);
    await runAsSystem('test: trash', () =>
      ticketingModels(stores.mongo.connection)
        .tickets.updateOne(
          { _id: new mongoose.Types.ObjectId(id) },
          { $set: { deletedAt: inst.clock.now(), deletedBy: null, deleteReason: 'deleted' } },
        )
        .exec(),
    );
    const after = await rollup();
    expect(after.started).toBe(before.started - 1);
    expect(after.answeredTurns).toBe(before.answeredTurns - 1);
  });

  it('purging a chat removes its AI turn log', async () => {
    const { id } = await aiChat(ctx);
    const turns = () =>
      runAsSystem('test: turns', () =>
        inst.api.ai.repo.m.chatTurns
          .countDocuments({
            workspaceId: ctx.owner.workspaceId,
            ticketId: new mongoose.Types.ObjectId(id),
          })
          .exec(),
      );
    expect(await turns()).toBeGreaterThan(0);
    const t = await rawTicket(id);
    await request(inst.app)
      .delete(`${ws(ctx.owner)}/tickets/${id}`)
      .set(bearer(ctx.owner.accessToken))
      .expect(200);
    const purge = await request(inst.app)
      .delete(`${ws(ctx.owner)}/ticket-trash/${id}`)
      .set(bearer(ctx.owner.accessToken))
      .send({ confirmNumber: t.number });
    expect(purge.status, purge.text).toBe(204);
    expect(await turns()).toBe(0);
  });
});

describe('visitor files and the AI assistant', () => {
  let ctx: AiWorkspace;
  beforeAll(async () => {
    ctx = await aiWorkspace();
  });

  it('a file on an AI-active chat hands it over (attachment_sent); the AI never answers it', async () => {
    const { token, id } = await aiChat(ctx);
    const calls = chatCalls();
    const res = await upload(token, 'screenshot.png', png(), 'Here is what I see');
    expect(res.status, res.text).toBe(201);
    await settleAi(inst);
    expect(chatCalls()).toBe(calls);
    const body = await thread(token);
    expect(body.conversation).toMatchObject({
      id,
      mode: 'human',
      handoverReason: 'attachment_sent',
    });
    expect(body.messages.filter((m: any) => m.author === 'ai')).toHaveLength(1);
    const last = body.messages.filter((m: any) => m.author === 'visitor').at(-1);
    expect(last.attachments).toEqual([
      {
        id: expect.stringMatching(/^[0-9a-f]{24}$/),
        name: 'screenshot.png',
        size: expect.any(Number),
        contentType: 'image/png',
        previewable: true,
      },
    ]);
    expect((await rawTicket(id)).aiChat.handover).toMatchObject({
      reason: 'attachment_sent',
      gate: 'rules',
    });
  });

  it('a conversation opened with a file is a classic chat (no AI)', async () => {
    const token = await visitor(ctx.key);
    const calls = chatCalls();
    const res = await upload(token, 'error.png', png(), q());
    expect(res.status, res.text).toBe(201);
    await settleAi(inst);
    expect(chatCalls()).toBe(calls);
    const body = await thread(token);
    expect(body.conversation.mode).toBe('human');
    expect((await rawTicket(body.conversation.id)).aiChat ?? null).toBeNull();
  });
});
