import { describe, expect, it } from 'vitest';
import {
  CONTRACTS,
  attachmentCountLabel,
  displayMessageText,
  isAutoAttachmentCaption,
  messagePreview,
  widgetAttachmentParamsSchema,
  widgetMessageSchema,
} from '../src/index.js';

describe('attachment wording (ADR-0023)', () => {
  it('labels file counts in the singular and plural', () => {
    expect(attachmentCountLabel(1)).toBe('📎 1 attachment');
    expect(attachmentCountLabel(3)).toBe('📎 3 attachments');
  });

  it('previews text with folded whitespace, capped at 280 characters', () => {
    expect(messagePreview('  Order\n\n 4411   missing ', 0)).toBe('Order 4411 missing');
    expect(messagePreview('x'.repeat(400), 2)).toHaveLength(280);
  });

  it('a message that is only files previews as the attachment label; nothing at all is empty', () => {
    expect(messagePreview('', 1)).toBe('📎 1 attachment');
    expect(messagePreview(' \n\t ', 2)).toBe('📎 2 attachments');
    expect(messagePreview('', 0)).toBe('');
  });

  it('recognises only the exact old automatic caption of a single file', () => {
    const one = [{ name: 'Screenshot 22-29-10.png' }];
    expect(isAutoAttachmentCaption('Attached Screenshot 22-29-10.png', one)).toBe(true);
    expect(displayMessageText('Attached Screenshot 22-29-10.png', one)).toBe('');
    // The sender's own words, another file's name, two files or no file: kept as written.
    expect(isAutoAttachmentCaption('Attached Screenshot 22-29-10.png please', one)).toBe(false);
    expect(isAutoAttachmentCaption('attached Screenshot 22-29-10.png', one)).toBe(false);
    expect(isAutoAttachmentCaption('Attached other.png', one)).toBe(false);
    expect(isAutoAttachmentCaption('Attached a.png', [{ name: 'a.png' }, { name: 'b.png' }])).toBe(
      false,
    );
    expect(isAutoAttachmentCaption('Attached a.png', [])).toBe(false);
    expect(displayMessageText('See the screenshot', one)).toBe('See the screenshot');
  });

  it('also hides the old caption when the stored name had its extension corrected', () => {
    // Sent as "shot" (or "shot.html") holding a PNG: stored as "shot.png", caption kept the original.
    const png = [{ name: 'shot.png', contentType: 'image/png' }];
    expect(isAutoAttachmentCaption('Attached shot', png)).toBe(true);
    expect(isAutoAttachmentCaption('Attached shot.html', png)).toBe(true);
    expect(isAutoAttachmentCaption('Attached shot.png', png)).toBe(true);
    // Another name, or a type that is not stored: still the sender's words.
    expect(isAutoAttachmentCaption('Attached other', png)).toBe(false);
    expect(isAutoAttachmentCaption('Attached ', png)).toBe(false);
    expect(
      isAutoAttachmentCaption('Attached shot', [{ name: 'shot.png', contentType: 'video/mp4' }]),
    ).toBe(false);
    expect(isAutoAttachmentCaption('Attached shot', [{ name: 'shot.png' }])).toBe(false);
  });
});

describe('widget attachments contract', () => {
  const base = {
    id: 'a'.repeat(24),
    author: 'visitor',
    text: '',
    createdAt: '2026-12-03T10:00:00.000Z',
  };

  it('carries id, type and previewability; a file kept as metadata has a null id', () => {
    const parsed = widgetMessageSchema.parse({
      ...base,
      attachments: [
        {
          id: 'b'.repeat(24),
          name: 'a.png',
          size: 10,
          contentType: 'image/png',
          previewable: true,
        },
        { id: null, name: 'b.docx', size: 10, contentType: 'application/x', previewable: false },
      ],
    });
    expect(parsed.text).toBe('');
    expect(parsed.attachments.map((a) => a.id)).toEqual(['b'.repeat(24), null]);
  });

  it('rejects attachments without the visitor-safe fields or with a malformed id', () => {
    expect(
      widgetMessageSchema.safeParse({ ...base, attachments: [{ name: 'a.png', size: 1 }] }).success,
    ).toBe(false);
    expect(
      widgetMessageSchema.safeParse({
        ...base,
        attachments: [
          { id: 'nope', name: 'a.png', size: 1, contentType: 'image/png', previewable: true },
        ],
      }).success,
    ).toBe(false);
  });

  it('declares the visitor download route with object-id params and a disposition query', () => {
    const c = CONTRACTS.getWidgetAttachment;
    expect(c.path).toBe('/api/v1/widget/messages/:messageId/attachments/:attachmentId');
    expect(c.auth).toBe('widgetVisitor');
    expect(c.stream).toBe('application/octet-stream');
    expect(c.query.parse({}).disposition).toBe('attachment');
    expect(c.query.safeParse({ disposition: 'page' }).success).toBe(false);
    expect(
      widgetAttachmentParamsSchema.safeParse({ messageId: '../x', attachmentId: 'a'.repeat(24) })
        .success,
    ).toBe(false);
  });
});
