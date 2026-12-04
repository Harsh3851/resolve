import type { Message } from '@resolve/shared';
import mongoose from 'mongoose';
import { afterAll, describe, expect, it } from 'vitest';
import { ticketingModels, type MessageDoc } from '../../src/infra/mongo/models/ticketing.js';
import { messageTextForModel } from '../../src/modules/ai/message-text.js';
import { isPreviewable, toMessageSummary } from '../../src/modules/tickets/mapping.js';

/**
 * Messages that are only files (ADR-0023): a widget file without a caption, a mail with an empty
 * body. They are stored with empty text, summarised as "📎 n attachments" and read by the models
 * as a note naming the files; a message with neither text nor files is still refused.
 */

const file = (name: string, over: Partial<MessageDoc['attachments'][number]> = {}) => ({
  name,
  size: 120,
  contentType: 'image/png',
  sha256: null,
  fileId: new mongoose.Types.ObjectId(),
  note: null,
  ...over,
});

function doc(over: Partial<MessageDoc>): MessageDoc {
  return {
    _id: new mongoose.Types.ObjectId(),
    workspaceId: '01JDZ8Q6V3C2M4X7Y9B0N1P2R3',
    ticketId: new mongoose.Types.ObjectId(),
    direction: 'in',
    authorType: 'customer',
    authorId: null,
    text: '',
    htmlSanitized: null,
    email: null,
    attachments: [],
    attachmentsOmitted: 0,
    delivery: null,
    createdAt: new Date('2026-12-03T10:00:00Z'),
    ...over,
  };
}

const connection = mongoose.createConnection();
afterAll(async () => {
  await connection.close();
});

describe('message model: text or files', () => {
  const { messages } = ticketingModels(connection);
  const errorsOf = (d: Partial<MessageDoc>) => {
    const { _id: _ignored, ...rest } = doc(d);
    return new messages(rest).validateSync()?.errors ?? {};
  };

  it('accepts an empty text when the message carries files (stored or noted)', () => {
    expect(errorsOf({ text: '', attachments: [file('a.png')] })).toEqual({});
    expect(errorsOf({ text: '', attachmentsOmitted: 2 })).toEqual({});
  });

  it('refuses a message with neither text nor files, and a missing text', () => {
    expect(Object.keys(errorsOf({ text: '' }))).toEqual(['text']);
    expect(Object.keys(errorsOf({ text: '  \n ' }))).toEqual(['text']);
    const missing = new messages({ ...doc({ attachments: [file('a.png')] }), text: undefined });
    expect(Object.keys(missing.validateSync()?.errors ?? {})).toEqual(['text']);
  });

  it('keeps accepting ordinary text and mail whose text came from HTML', () => {
    expect(errorsOf({ text: 'hello' })).toEqual({});
    expect(errorsOf({ text: '', htmlSanitized: '<p>hi</p>' })).toEqual({});
  });
});

describe('realtime and webhook previews', () => {
  it('a file-only message previews as the attachment label, text as itself', () => {
    expect(toMessageSummary(doc({ attachments: [file('a.png')] })).preview).toBe('📎 1 attachment');
    expect(toMessageSummary(doc({ attachments: [file('a.png'), file('b.pdf')] })).preview).toBe(
      '📎 2 attachments',
    );
    expect(
      toMessageSummary(doc({ text: ' Order\n4411 ', attachments: [file('a.png')] })).preview,
    ).toBe('Order 4411');
  });

  it('only stored raster images are previewable', () => {
    expect(isPreviewable(file('a.png'))).toBe(true);
    expect(isPreviewable(file('a.pdf', { contentType: 'application/pdf' }))).toBe(false);
    expect(isPreviewable(file('a.png', { fileId: null, note: 'too_large' }))).toBe(false);
    expect(isPreviewable(file('a.svg', { contentType: 'image/svg+xml' }))).toBe(false);
  });
});

describe('what the AI reads for a message', () => {
  const att = (name: string): Message['attachments'][number] => ({
    id: null,
    name,
    size: 1,
    contentType: 'application/pdf',
    sha256: null,
    note: null,
    previewable: false,
  });

  it('text stays as written, with or without files', () => {
    expect(messageTextForModel({ text: 'Where is my order?', attachments: [] })).toBe(
      'Where is my order?',
    );
    expect(messageTextForModel({ text: 'See this', attachments: [att('a.pdf')] })).toBe('See this');
  });

  it('a file-only message names its files instead of reading as an empty turn', () => {
    expect(messageTextForModel({ text: '', attachments: [att('invoice.pdf')] })).toBe(
      '[Sent a file: invoice.pdf]',
    );
    expect(messageTextForModel({ text: ' ', attachments: [att('a.png'), att('b.pdf')] })).toBe(
      '[Sent 2 files: a.png, b.pdf]',
    );
    const many = Array.from({ length: 7 }, (_, i) => att(`f${String(i)}.png`));
    expect(messageTextForModel({ text: '', attachments: many })).toBe(
      '[Sent 7 files: f0.png, f1.png, f2.png, f3.png, f4.png and 2 more]',
    );
  });

  it('caps long file names and never crashes on a message with nothing', () => {
    const long = messageTextForModel({ text: '', attachments: [att('x'.repeat(500))] });
    expect(long.length).toBeLessThan(150);
    expect(messageTextForModel({ text: '', attachments: [] })).toBe('');
  });
});
