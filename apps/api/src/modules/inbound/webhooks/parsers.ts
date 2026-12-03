import { createHash } from 'node:crypto';
import { ATTACHMENT_LIMITS } from '@resolve/shared';
import busboy from 'busboy';
import * as z from 'zod';
import {
  buildInboundEmail,
  headerMap,
  normaliseMessageId,
  parseAddressList,
  parseHeaderBlock,
  parseMessageIdList,
  parseMime,
  storableContent,
  type InboundAttachment,
  type InboundEmail,
} from '../email.js';

/*
 * Provider payload -> InboundEmail. Each parser receives the raw body (already size-capped and
 * read only after the route key / basic auth were verified) and rejects malformed input with
 * MalformedPayloadError (400). Attachment contents are hashed and measured; small ones keep their
 * bytes for content storage (ADR-0022), larger ones are metadata only.
 */

export class MalformedPayloadError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MalformedPayloadError';
  }
}

export interface FormData {
  fields: Map<string, string>;
  files: InboundAttachment[];
}

const MAX_FILE_BYTES = 10 * 1024 * 1024;

/** Parses multipart/form-data or application/x-www-form-urlencoded from a buffered body. */
export function parseForm(body: Buffer, contentType: string): Promise<FormData> {
  if (/^application\/x-www-form-urlencoded/i.test(contentType)) {
    const params = new URLSearchParams(body.toString('utf8'));
    const fields = new Map<string, string>();
    for (const [k, v] of params) if (!fields.has(k)) fields.set(k, v);
    return Promise.resolve({ fields, files: [] });
  }
  if (!/^multipart\/form-data/i.test(contentType)) {
    return Promise.reject(new MalformedPayloadError('expected a form post'));
  }
  return new Promise((resolve, reject) => {
    let bb: busboy.Busboy;
    try {
      bb = busboy({
        headers: { 'content-type': contentType },
        limits: { fields: 200, fieldSize: MAX_FILE_BYTES, files: 50, fileSize: MAX_FILE_BYTES },
      });
    } catch {
      reject(new MalformedPayloadError('invalid multipart boundary'));
      return;
    }
    const fields = new Map<string, string>();
    const files: InboundAttachment[] = [];
    bb.on('field', (name, value) => {
      if (!fields.has(name)) fields.set(name, value);
    });
    bb.on('file', (_field, stream, info) => {
      const hash = createHash('sha256');
      let size = 0;
      let chunks: Buffer[] | null = [];
      stream.on('data', (chunk: Buffer) => {
        size += chunk.length;
        hash.update(chunk);
        // Bytes are kept only while the file is small enough to be stored.
        if (chunks && size <= ATTACHMENT_LIMITS.maxBytes) chunks.push(chunk);
        else chunks = null;
      });
      stream.on('end', () => {
        const content = chunks ? storableContent(Buffer.concat(chunks, size)) : undefined;
        files.push({
          name: (info.filename === undefined || info.filename === ''
            ? 'attachment'
            : info.filename
          ).slice(0, 255),
          size,
          contentType: (info.mimeType || 'application/octet-stream').slice(0, 127),
          sha256: hash.digest('hex'),
          ...(content ? { content } : {}),
        });
      });
    });
    bb.on('error', () => {
      reject(new MalformedPayloadError('malformed multipart body'));
    });
    bb.on('close', () => {
      resolve({ fields, files });
    });
    bb.end(body);
  });
}

// ------------------------------------------------------------------ Postmark (JSON)

const postmarkAddress = z.object({ Email: z.string(), Name: z.string().optional() }).loose();
const postmarkSchema = z
  .object({
    MessageID: z.string().optional(),
    From: z.string().optional(),
    FromFull: postmarkAddress.optional(),
    To: z.string().optional(),
    ToFull: z.array(postmarkAddress).optional(),
    Cc: z.string().optional(),
    CcFull: z.array(postmarkAddress).optional(),
    OriginalRecipient: z.string().optional(),
    Subject: z.string().optional(),
    TextBody: z.string().optional(),
    HtmlBody: z.string().optional(),
    Date: z.string().optional(),
    Headers: z.array(z.object({ Name: z.string(), Value: z.string() })).optional(),
    Attachments: z
      .array(
        z.object({
          Name: z.string(),
          Content: z.string().optional(),
          ContentType: z.string(),
          ContentLength: z.number().optional(),
        }),
      )
      .optional(),
  })
  .loose();

const fromFull = (a: z.infer<typeof postmarkAddress>) => ({
  address: a.Email.trim().normalize('NFC').toLowerCase(),
  name: a.Name?.trim() ? a.Name.trim() : null,
});

export function parsePostmark(body: Buffer): InboundEmail {
  let json: unknown;
  try {
    json = JSON.parse(body.toString('utf8'));
  } catch {
    throw new MalformedPayloadError('body is not JSON');
  }
  const parsed = postmarkSchema.safeParse(json);
  if (!parsed.success) throw new MalformedPayloadError('not a Postmark inbound payload');
  const p = parsed.data;
  const pairs = (p.Headers ?? []).map((h) => [h.Name, h.Value] as const);
  // Postmark adds its own Received-SPF; a second one was written by the sender, and which one comes
  // first depends on ordering, so the verdict is ambiguous and dropped (re-review RL1).
  const spfCount = pairs.filter(([k]) => k.toLowerCase() === 'received-spf').length;
  const headers = headerMap(
    spfCount > 1 ? pairs.filter(([k]) => k.toLowerCase() !== 'received-spf') : pairs,
  );
  const attachments: InboundAttachment[] = (p.Attachments ?? []).map((a) => {
    const content = a.Content ? Buffer.from(a.Content, 'base64') : Buffer.alloc(0);
    return {
      name: a.Name.slice(0, 255),
      size: a.Content ? content.length : (a.ContentLength ?? 0),
      contentType: a.ContentType.slice(0, 127),
      sha256: a.Content ? createHash('sha256').update(content).digest('hex') : null,
      ...(a.Content && storableContent(content) ? { content } : {}),
    };
  });
  return buildInboundEmail({
    provider: 'postmark',
    messageId: normaliseMessageId(headers.get('message-id')),
    inReplyTo: normaliseMessageId(headers.get('in-reply-to')),
    references: parseMessageIdList(headers.get('references')),
    from: p.FromFull ? fromFull(p.FromFull) : (parseAddressList(p.From)[0] ?? null),
    to: p.ToFull ? p.ToFull.map(fromFull) : parseAddressList(p.To),
    cc: p.CcFull ? p.CcFull.map(fromFull) : parseAddressList(p.Cc),
    deliveredTo: p.OriginalRecipient ? [p.OriginalRecipient] : [],
    subject: p.Subject ?? null,
    text: p.TextBody ?? null,
    html: p.HtmlBody ?? null,
    attachments,
    headers,
    date: p.Date ?? null,
  });
}

// ------------------------------------------------------------------ SendGrid Inbound Parse

export async function parseSendgrid(body: Buffer, contentType: string): Promise<InboundEmail> {
  const form = await parseForm(body, contentType);
  // Provider verdicts (form fields set by SendGrid) under reserved names, overwriting any header
  // of the same name the sender may have written.
  let envelopeFrom = '';
  try {
    const env = JSON.parse(form.fields.get('envelope') ?? '{}') as { from?: unknown };
    if (typeof env.from === 'string') envelopeFrom = env.from;
  } catch {
    throw new MalformedPayloadError('envelope is not JSON');
  }
  const verdicts = (h: ReadonlyMap<string, string>) => {
    const out = new Map(h);
    out.set('x-sendgrid-dkim', (form.fields.get('dkim') ?? '').slice(0, 2_000));
    out.set('x-sendgrid-spf', (form.fields.get('SPF') ?? '').slice(0, 100));
    out.set('x-sendgrid-envelope-from', envelopeFrom.slice(0, 254));
    return out;
  };
  const raw = form.fields.get('email');
  if (raw) {
    const parsed = await parseMime(raw, 'sendgrid');
    return { ...parsed, headers: verdicts(parsed.headers) };
  }
  const headerBlock = form.fields.get('headers');
  if (!headerBlock && !form.fields.has('from')) {
    throw new MalformedPayloadError('not a SendGrid Inbound Parse payload');
  }
  const headers = verdicts(parseHeaderBlock(headerBlock ?? ''));
  let envelopeTo: string[] = [];
  try {
    const env = JSON.parse(form.fields.get('envelope') ?? '{}') as { to?: unknown };
    if (Array.isArray(env.to))
      envelopeTo = env.to.filter((x): x is string => typeof x === 'string');
  } catch {
    throw new MalformedPayloadError('envelope is not JSON');
  }
  return buildInboundEmail({
    provider: 'sendgrid',
    messageId: normaliseMessageId(headers.get('message-id')),
    inReplyTo: normaliseMessageId(headers.get('in-reply-to')),
    references: parseMessageIdList(headers.get('references')),
    from: parseAddressList(form.fields.get('from') ?? headers.get('from'))[0] ?? null,
    to: parseAddressList(form.fields.get('to') ?? headers.get('to')),
    cc: parseAddressList(form.fields.get('cc') ?? headers.get('cc')),
    deliveredTo: envelopeTo,
    subject: form.fields.get('subject') ?? headers.get('subject') ?? null,
    text: form.fields.get('text') ?? null,
    html: form.fields.get('html') ?? null,
    attachments: form.files,
    headers,
  });
}

// ------------------------------------------------------------------ Mailgun routes

export interface MailgunPayload {
  email: InboundEmail;
  timestamp: string;
  token: string;
  signature: string;
}

export async function parseMailgun(body: Buffer, contentType: string): Promise<MailgunPayload> {
  const form = await parseForm(body, contentType);
  const f = form.fields;
  const timestamp = f.get('timestamp') ?? '';
  const token = f.get('token') ?? '';
  const signature = f.get('signature') ?? '';
  if (!timestamp || !token || !signature)
    throw new MalformedPayloadError('missing signature fields');
  let pairs: [string, string][] = [];
  const rawHeaders = f.get('message-headers');
  if (rawHeaders) {
    try {
      const parsed = JSON.parse(rawHeaders) as unknown;
      if (Array.isArray(parsed)) {
        pairs = parsed.filter(
          (p): p is [string, string] =>
            Array.isArray(p) && typeof p[0] === 'string' && typeof p[1] === 'string',
        );
      }
    } catch {
      throw new MalformedPayloadError('message-headers is not JSON');
    }
  }
  // Only Mailgun's own form fields count as verdicts; same-named mail headers are discarded.
  const headers = headerMap(pairs.filter(([k]) => !/^x-mailgun-/i.test(k)));
  headers.set('x-mailgun-spf', (f.get('X-Mailgun-Spf') ?? '').slice(0, 100));
  headers.set(
    'x-mailgun-dkim-check-result',
    (f.get('X-Mailgun-Dkim-Check-Result') ?? '').slice(0, 100),
  );
  headers.set('x-mailgun-sender', (f.get('sender') ?? '').slice(0, 254));
  return {
    timestamp,
    token,
    signature,
    email: buildInboundEmail({
      provider: 'mailgun',
      messageId: normaliseMessageId(f.get('Message-Id') ?? headers.get('message-id')),
      inReplyTo: normaliseMessageId(f.get('In-Reply-To') ?? headers.get('in-reply-to')),
      references: parseMessageIdList(f.get('References') ?? headers.get('references')),
      from: parseAddressList(f.get('from') ?? f.get('sender'))[0] ?? null,
      to: parseAddressList(f.get('To') ?? headers.get('to')),
      cc: parseAddressList(f.get('Cc') ?? headers.get('cc')),
      deliveredTo: f.get('recipient') ? (f.get('recipient') ?? '').split(',') : [],
      subject: f.get('subject') ?? headers.get('subject') ?? null,
      text: f.get('body-plain') ?? null,
      html: f.get('body-html') ?? null,
      attachments: form.files,
      headers,
    }),
  };
}
