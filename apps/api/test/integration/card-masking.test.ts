/* eslint-disable @typescript-eslint/no-unsafe-member-access -- supertest response bodies and raw Mongo documents are untyped; each value is asserted with expect() */
import request from 'supertest';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  API,
  bearer,
  createUser,
  resetDatabase,
  startStores,
  stopStores,
  type Stores,
  type TestUser,
} from '../helpers/api-harness.js';
import {
  createChannel,
  startTicketingInstance,
  type TicketingInstance,
} from '../helpers/ticketing.js';

/*
 * Payment card data at rest (functional audit): full card numbers (last four kept) and security
 * codes are masked before anything is stored, on every channel that writes a message: the API,
 * replies, internal notes and inbound mail (text, HTML and subject), and the ticket subject.
 * The raw Mongo documents are checked, not only the API views.
 */
const PAN = '4111 1111 1111 1111';
const MASKED = '•••• •••• •••• 1111';

let stores: Stores;
let inst: TicketingInstance;
let owner: TestUser;

beforeAll(async () => {
  stores = await startStores();
  inst = startTicketingInstance(stores);
  await resetDatabase(stores.db);
  owner = await createUser(inst);
});
afterAll(async () => {
  await inst.api.stop();
  await stopStores(stores);
});

const db = () => {
  const d = stores.mongo.connection.db;
  if (!d) throw new Error('mongo not connected');
  return d;
};
const ws = () => `${API}/workspaces/${owner.workspaceId}`;
/** Every stored message and ticket of the workspace, as raw JSON text. */
async function storedText(): Promise<string> {
  const messages = await db()
    .collection('messages')
    .find({ workspaceId: owner.workspaceId })
    .toArray();
  const tickets = await db()
    .collection('tickets')
    .find({ workspaceId: owner.workspaceId })
    .toArray();
  return JSON.stringify([messages, tickets]);
}

describe('card numbers and security codes never reach storage', () => {
  let ticketId = '';

  it('API ticket creation: subject and text are masked and the message is flagged', async () => {
    const res = await request(inst.app)
      .post(`${ws()}/tickets`)
      .set(bearer(owner.accessToken))
      .send({
        subject: `Refund to card ${PAN}`,
        customer: { email: 'card.customer@example.com' },
        text: `Please refund my card ${PAN}, expiry 12/29, CVV 123. Order 5512345 was cancelled.`,
      });
    expect(res.status).toBe(201);
    ticketId = res.body.id as string;
    expect(res.body.subject).toBe(`Refund to card ${MASKED}`);
    const detail = await request(inst.app)
      .get(`${ws()}/tickets/${ticketId}`)
      .set(bearer(owner.accessToken));
    const text = detail.body.messages[0].text as string;
    expect(text).toContain(MASKED);
    expect(text).toContain('CVV •••');
    // Ordinary numbers stay readable.
    expect(text).toContain('Order 5512345');
    const raw = await db()
      .collection('messages')
      .findOne({ workspaceId: owner.workspaceId, authorType: 'customer' });
    expect(raw?.['redactions']).toEqual({ cards: 1, cvv: 1 });
  });

  it('replies, internal notes and subject edits are masked too', async () => {
    const reply = await request(inst.app)
      .post(`${ws()}/tickets/${ticketId}/replies`)
      .set(bearer(owner.accessToken))
      .send({ text: `We refunded ${PAN}.` });
    expect(reply.status).toBe(201);
    const note = await request(inst.app)
      .post(`${ws()}/tickets/${ticketId}/notes`)
      .set(bearer(owner.accessToken))
      .send({ text: `Customer read out 5555-5555-5555-4444 and security code 9876 on the call` });
    expect(note.status).toBe(201);
    const edit = await request(inst.app)
      .patch(`${ws()}/tickets/${ticketId}`)
      .set(bearer(owner.accessToken))
      .send({ subject: `Card 5555555555554444 refund` });
    expect(edit.status).toBe(200);
    expect(edit.body.subject).toBe('Card •••• •••• •••• 4444 refund');
  });

  it('inbound mail: text, sanitised HTML and subject are masked', async () => {
    const c = await createChannel(inst, owner, { webhookProvider: 'postmark' });
    const res = await request(inst.app)
      .post(`${API}/inbound/email/postmark/${c.routeKey ?? ''}`)
      .set(
        'Authorization',
        `Basic ${Buffer.from(`${c.basicAuth?.username ?? ''}:${c.basicAuth?.password ?? ''}`).toString('base64')}`,
      )
      .send({
        MessageID: 'pm-card-1',
        FromFull: { Email: 'mail.customer@example.com', Name: 'Mia' },
        ToFull: [{ Email: 'support@inbound.example.com', Name: '' }],
        Subject: `Charged twice on 3782 822463 10005`,
        TextBody: `My Amex 3782 822463 10005 (CID: 4321) was charged twice. Call +91 98765 43210.`,
        HtmlBody: `<p>My Amex <b>3782 822463 10005</b> was charged twice.</p>`,
        Headers: [{ Name: 'Message-ID', Value: '<card-1@mail.example.com>' }],
        Attachments: [],
      });
    expect(res.status).toBe(200);
    const msg = await db()
      .collection('messages')
      .findOne({ workspaceId: owner.workspaceId, 'email.messageId': 'card-1@mail.example.com' });
    expect(msg?.['text']).toBe(
      'My Amex •••• •••• •••• 0005 (CID: ••••) was charged twice. Call +91 98765 43210.',
    );
    // HTML is masked in place (digits replaced, markup and grouping kept).
    expect(msg?.['htmlSanitized']).toContain('<b>•••• •••••• •0005</b>');
    expect(msg?.['htmlSanitized']).not.toMatch(/3782|822463/);
    expect(msg?.['email']?.subject).toBe('Charged twice on •••• •••• •••• 0005');
    expect(msg?.['redactions']).toEqual({ cards: 3, cvv: 1 });
  });

  it('nothing stored anywhere in the workspace holds a full card number or security code', async () => {
    const all = await storedText();
    for (const secret of [
      '4111111111111111',
      '4111 1111 1111 1111',
      '5555-5555-5555-4444',
      '5555555555554444',
      '3782 822463 10005',
      'CVV 123',
      'security code 9876',
      'CID: 4321',
    ]) {
      expect(all).not.toContain(secret);
    }
  });

  it('a message without card data carries no flag and is stored as written', async () => {
    const res = await request(inst.app)
      .post(`${ws()}/tickets`)
      .set(bearer(owner.accessToken))
      .send({
        subject: 'Order 4111111111111112 late',
        customer: { email: 'plain.customer@example.com' },
        text: 'Tracking 9400111202555555555, invoice 2026-118, phone 9876543210.',
      });
    expect(res.status).toBe(201);
    expect(res.body.subject).toBe('Order 4111111111111112 late');
    const raw = await db()
      .collection('messages')
      .findOne({ workspaceId: owner.workspaceId, text: /^Tracking/ });
    expect(raw?.['text']).toBe('Tracking 9400111202555555555, invoice 2026-118, phone 9876543210.');
    expect(raw?.['redactions']).toBeUndefined();
  });
});
