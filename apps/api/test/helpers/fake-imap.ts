import { createServer, type Server, type Socket } from 'node:net';

/**
 * A minimal IMAP4rev1 server for integration tests: enough of the protocol for imapflow to
 * LOGIN, EXAMINE/SELECT a mailbox and UID FETCH sizes, full sources and header sections. It can
 * change UIDVALIDITY, drop the connection after N message bodies (connection loss), and echo
 * the presented password in a failed-login response (to prove we never log it).
 */
export interface FakeImapOptions {
  user: string;
  password: string;
}

interface Stored {
  uid: number;
  raw: Buffer;
}

export class FakeImapServer {
  uidValidity = 1;
  readonly commands: string[] = [];
  /** Destroy the socket after this many body fetches (then reset to undefined). */
  dropAfterBodies: number | undefined;
  /** Refuse connections (simulates the server being unreachable). */
  down = false;
  echoPasswordOnFailure = false;
  private messages: Stored[] = [];
  private nextUid = 1;
  private server: Server | undefined;
  private readonly sockets = new Set<Socket>();
  port = 0;

  constructor(private readonly opts: FakeImapOptions) {}

  add(raw: string | Buffer): number {
    const uid = this.nextUid++;
    this.messages.push({ uid, raw: Buffer.isBuffer(raw) ? raw : Buffer.from(raw, 'utf8') });
    return uid;
  }

  /** Simulates a mailbox rebuild: new UIDVALIDITY and renumbered UIDs. */
  renumber(): void {
    this.uidValidity++;
    this.nextUid = 1;
    this.messages = this.messages.map((m) => ({ ...m, uid: this.nextUid++ }));
  }

  async listen(): Promise<number> {
    this.server = createServer((socket) => {
      if (this.down) {
        socket.destroy();
        return;
      }
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
      socket.on('error', () => undefined);
      this.session(socket);
    });
    await new Promise<void>((resolve) => this.server?.listen(0, '127.0.0.1', resolve));
    const address = this.server.address();
    this.port = typeof address === 'object' && address ? address.port : 0;
    return this.port;
  }

  async close(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    await new Promise<void>((resolve) => {
      if (!this.server) resolve();
      else
        this.server.close(() => {
          resolve();
        });
    });
  }

  private session(socket: Socket): void {
    let buffer = '';
    let authed = false;
    const send = (line: string | Buffer) => {
      if (!socket.destroyed) socket.write(line);
    };
    send('* OK [CAPABILITY IMAP4rev1] fake imap ready\r\n');
    socket.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('latin1');
      let idx: number;
      while ((idx = buffer.indexOf('\r\n')) >= 0) {
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);
        this.handle(
          line,
          send,
          socket,
          () => authed,
          (v) => (authed = v),
        );
      }
    });
  }

  private parseSet(set: string): number[] {
    const max = this.messages.at(-1)?.uid ?? 0;
    const uids = new Set<number>();
    for (const part of set.split(',')) {
      const [a, b] = part.split(':');
      const lo = a === '*' ? max : Number(a);
      const hi = b === undefined ? lo : b === '*' ? max : Number(b);
      const [from, to] = lo <= hi ? [lo, hi] : [hi, lo];
      for (const m of this.messages) if (m.uid >= from && m.uid <= to) uids.add(m.uid);
    }
    return [...uids].sort((x, y) => x - y);
  }

  private handle(
    line: string,
    send: (l: string | Buffer) => void,
    socket: Socket,
    authed: () => boolean,
    setAuthed: (v: boolean) => void,
  ): void {
    const m = /^(\S+)\s+(.*)$/.exec(line);
    if (!m) return;
    const tag = m[1] ?? '*';
    const rest = m[2] ?? '';
    const [cmdRaw = '', ...args] = rest.split(' ');
    const cmd = cmdRaw.toUpperCase();
    this.commands.push(cmd === 'LOGIN' ? 'LOGIN ***' : `${cmd} ${args.join(' ')}`.trim());
    switch (cmd) {
      case 'CAPABILITY':
        send('* CAPABILITY IMAP4rev1\r\n');
        send(`${tag} OK CAPABILITY completed\r\n`);
        return;
      case 'NOOP':
        send(`${tag} OK NOOP completed\r\n`);
        return;
      case 'LOGIN': {
        const unq = (s: string | undefined) =>
          (s ?? '').replace(/^"(.*)"$/, '$1').replace(/\\(.)/g, '$1');
        const user = unq(args[0]);
        const pass = unq(args.slice(1).join(' '));
        if (user === this.opts.user && pass === this.opts.password) {
          setAuthed(true);
          send(`${tag} OK [CAPABILITY IMAP4rev1] LOGIN completed\r\n`);
        } else {
          const echo = this.echoPasswordOnFailure ? ` (got ${pass})` : '';
          send(`${tag} NO [AUTHENTICATIONFAILED] Invalid credentials${echo}\r\n`);
        }
        return;
      }
      case 'SELECT':
      case 'EXAMINE': {
        if (!authed()) {
          send(`${tag} NO not authenticated\r\n`);
          return;
        }
        const next = (this.messages.at(-1)?.uid ?? 0) + 1;
        send('* FLAGS (\\Seen \\Answered \\Flagged \\Deleted \\Draft)\r\n');
        send(`* ${String(this.messages.length)} EXISTS\r\n`);
        send('* 0 RECENT\r\n');
        send(`* OK [UIDVALIDITY ${String(this.uidValidity)}] UIDs valid\r\n`);
        send(`* OK [UIDNEXT ${String(next)}] Predicted next UID\r\n`);
        send('* OK [PERMANENTFLAGS ()] No permanent flags permitted\r\n');
        send(`${tag} OK [${cmd === 'EXAMINE' ? 'READ-ONLY' : 'READ-WRITE'}] ${cmd} completed\r\n`);
        return;
      }
      case 'UID': {
        const sub = (args[0] ?? '').toUpperCase();
        if (sub !== 'FETCH' || !authed()) {
          send(`${tag} BAD unsupported\r\n`);
          return;
        }
        const set = args[1] ?? '';
        const items = args.slice(2).join(' ').toUpperCase();
        for (const uid of this.parseSet(set)) {
          const seq = this.messages.findIndex((x) => x.uid === uid) + 1;
          const msg = this.messages[seq - 1];
          if (!msg) continue;
          const parts: (string | Buffer)[] = [`* ${String(seq)} FETCH (UID ${String(uid)}`];
          if (items.includes('RFC822.SIZE')) parts.push(` RFC822.SIZE ${String(msg.raw.length)}`);
          if (items.includes('BODY.PEEK[HEADER]') || items.includes('BODY[HEADER]')) {
            const end = msg.raw.indexOf('\r\n\r\n');
            const header = end >= 0 ? msg.raw.subarray(0, end + 4) : msg.raw;
            parts.push(` BODY[HEADER] {${String(header.length)}}\r\n`, header);
          } else if (items.includes('BODY.PEEK[]') || items.includes('BODY[]')) {
            if (this.dropAfterBodies !== undefined) {
              if (this.dropAfterBodies <= 0) {
                this.dropAfterBodies = undefined;
                socket.destroy();
                return;
              }
              this.dropAfterBodies--;
            }
            parts.push(` BODY[] {${String(msg.raw.length)}}\r\n`, msg.raw);
          }
          parts.push(')\r\n');
          for (const p of parts) send(p);
        }
        send(`${tag} OK UID FETCH completed\r\n`);
        return;
      }
      case 'LIST':
      case 'LSUB': {
        const pattern = args
          .slice(1)
          .join(' ')
          .replace(/^"(.*)"$/, '$1');
        if (pattern === '') send('* LIST (\\Noselect) "/" ""\r\n');
        else send(`* ${cmd} (\\HasNoChildren) "/" "${pattern}"\r\n`);
        send(`${tag} OK LIST completed\r\n`);
        return;
      }
      case 'LOGOUT':
        send('* BYE logging out\r\n');
        send(`${tag} OK LOGOUT completed\r\n`);
        socket.end();
        return;
      default:
        send(`${tag} BAD unknown command\r\n`);
    }
  }
}

/** Builds a raw RFC 822 message. */
export function rawMail(opts: {
  from: string;
  to: string;
  subject: string;
  body: string;
  messageId?: string;
  inReplyTo?: string;
  references?: string;
  headers?: Record<string, string>;
  deliveredTo?: string;
  html?: string;
}): string {
  const lines = [
    ...(opts.deliveredTo ? [`Delivered-To: ${opts.deliveredTo}`] : []),
    `From: ${opts.from}`,
    `To: ${opts.to}`,
    `Subject: ${opts.subject}`,
    `Date: Sat, 28 Nov 2026 10:00:00 +0000`,
    ...(opts.messageId ? [`Message-ID: <${opts.messageId}>`] : []),
    ...(opts.inReplyTo ? [`In-Reply-To: <${opts.inReplyTo}>`] : []),
    ...(opts.references ? [`References: ${opts.references}`] : []),
    ...Object.entries(opts.headers ?? {}).map(([k, v]) => `${k}: ${v}`),
    'MIME-Version: 1.0',
  ];
  if (opts.html) {
    const b = 'BOUNDARY42';
    lines.push(`Content-Type: multipart/alternative; boundary="${b}"`, '');
    lines.push(`--${b}`, 'Content-Type: text/plain; charset=utf-8', '', opts.body);
    lines.push(`--${b}`, 'Content-Type: text/html; charset=utf-8', '', opts.html, `--${b}--`, '');
  } else {
    lines.push('Content-Type: text/plain; charset=utf-8', '', opts.body, '');
  }
  return lines.join('\r\n');
}
