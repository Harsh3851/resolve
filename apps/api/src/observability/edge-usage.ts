import { Schema, type Connection, type Model } from 'mongoose';
import type { Logger } from 'pino';
import { markSystemSchema } from '../infra/mongo/tenancy-plugin.js';

/*
 * Pages Functions daily quota (release security RS-M5). Every request through the Cloudflare
 * Pages Function proxy counts against the free plan's daily request quota (100 000 per day, reset
 * at 00:00 UTC); past it the whole API path fails for every tenant until the reset. Static assets
 * do not count (`_routes.json` limits the Function to /api/* and /health). The API sees every
 * proxied request, so it counts them per UTC day across instances and alerts the operator at 70 %
 * and 90 % of the quota, once per day each.
 */

interface EdgeUsageDoc {
  _id: string;
  count: number;
  expiresAt: Date;
}

const schema = markSystemSchema(
  new Schema<EdgeUsageDoc>(
    { _id: String, count: Number, expiresAt: Date },
    { collection: 'edge_usage', versionKey: false },
  ),
);
schema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export interface EdgeUsageOptions {
  /** Daily request quota of the edge (Pages Functions free plan: 100 000). */
  dailyLimit: number;
  /** Alert thresholds as fractions of the quota (default 0.7 and 0.9). */
  thresholds?: readonly number[];
  /** How often counts are written (default 60 s). */
  flushMs?: number;
  now?: () => Date;
}

export type EdgeAlert = (key: string, subject: string, details: Record<string, unknown>) => void;

export class EdgeUsageMonitor {
  private pending = 0;
  private readonly alerted = new Set<string>();
  private readonly model: Model<EdgeUsageDoc>;
  private timer: NodeJS.Timeout | null = null;
  private readonly thresholds: readonly number[];
  private readonly now: () => Date;

  constructor(
    connection: Connection,
    private readonly opts: EdgeUsageOptions,
    private readonly logger?: Logger,
    private readonly alert?: EdgeAlert,
  ) {
    this.model =
      (connection.models['EdgeUsage'] as Model<EdgeUsageDoc> | undefined) ??
      connection.model<EdgeUsageDoc>('EdgeUsage', schema);
    this.thresholds = [...(opts.thresholds ?? [0.7, 0.9])].sort((a, b) => b - a);
    this.now = opts.now ?? (() => new Date());
  }

  /** One proxied request (synchronous, no I/O). */
  count(): void {
    this.pending++;
  }

  /** Writes the pending count and alerts on a crossed threshold. Returns today's total. */
  async flush(): Promise<number | null> {
    if (this.pending === 0) return null;
    const n = this.pending;
    this.pending = 0;
    const now = this.now();
    const day = now.toISOString().slice(0, 10);
    let total: number;
    try {
      const doc = await this.model
        .findOneAndUpdate(
          { _id: day },
          {
            $inc: { count: n },
            $setOnInsert: { expiresAt: new Date(now.getTime() + 3 * 86_400_000) },
          },
          { upsert: true, new: true },
        )
        .lean<EdgeUsageDoc>();
      total = doc.count;
    } catch (err) {
      this.pending += n;
      this.logger?.warn({ err }, 'edge usage count not written; retrying on the next flush');
      return null;
    }
    const crossed = this.thresholds.find((t) => total >= t * this.opts.dailyLimit);
    if (crossed !== undefined) {
      const key = `${day}:${String(crossed)}`;
      if (!this.alerted.has(key)) {
        this.alerted.add(key);
        if (this.alerted.size > 100) this.alerted.clear();
        const details = {
          requestsToday: total,
          dailyLimit: this.opts.dailyLimit,
          percent: Math.round((total / this.opts.dailyLimit) * 100),
          resetsAt: `${day}T24:00:00Z`,
        };
        this.logger?.error(details, 'Pages Functions daily quota nearly used');
        this.alert?.(
          `edge-quota:${String(crossed)}`,
          `Pages Functions quota at ${String(details.percent)} % today`,
          details,
        );
      }
    }
    return total;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.flush(), this.opts.flushMs ?? 60_000);
    this.timer.unref();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.flush();
  }
}
