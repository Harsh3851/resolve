/* eslint-disable @typescript-eslint/no-unsafe-class-instance-assignment -- Mongoose types SchemaTypeOptions as a class; schema definitions are plain option objects by design */
import {
  NOTIFICATION_RETENTION_DAYS,
  NOTIFICATION_TYPES,
  type AiHandoverReason,
  type NotificationType,
  type SlaKind,
} from '@resolve/shared';
import { Schema, type Connection, type Model, type Types } from 'mongoose';

/*
 * Notification feed (ADR-0024): one document per recipient and source event. Tenant collection:
 * `workspaceId` leads every index (the TTL index aside, which never answers a query).
 */

export interface NotificationDoc {
  _id: Types.ObjectId;
  workspaceId: string;
  /** Recipient (member ULID). */
  userId: string;
  type: NotificationType;
  ticketId: Types.ObjectId;
  ticketNumber: number;
  subject: string;
  snippet: string;
  actorLabel: string;
  slaKind: SlaKind | null;
  handoverReason: AiHandoverReason | null;
  /** The committed event this came from (`seq:<n>`): a re-run job never notifies twice. */
  sourceKey: string;
  createdAt: Date;
  readAt: Date | null;
}

const notificationSchema = new Schema<NotificationDoc>(
  {
    workspaceId: { type: String, required: true, immutable: true },
    userId: { type: String, required: true, immutable: true },
    type: { type: String, enum: NOTIFICATION_TYPES, required: true },
    ticketId: { type: Schema.Types.ObjectId, required: true },
    ticketNumber: { type: Number, required: true },
    subject: { type: String, default: '' },
    snippet: { type: String, default: '' },
    actorLabel: { type: String, default: '' },
    slaKind: { type: String, default: null },
    handoverReason: { type: String, default: null },
    sourceKey: { type: String, required: true },
    createdAt: { type: Date, required: true },
    readAt: { type: Date, default: null },
  },
  { collection: 'notifications', versionKey: false, minimize: false },
);
// Idempotency: one notification per recipient and source event.
notificationSchema.index({ workspaceId: 1, userId: 1, sourceKey: 1 }, { unique: true });
// The feed (newest first, keyset by _id) and its trim.
notificationSchema.index({ workspaceId: 1, userId: 1, _id: -1 });
// Unread count and "mark all read".
notificationSchema.index({ workspaceId: 1, userId: 1, readAt: 1 });
// "Mark this ticket's notifications read" when a member opens it; ticket purge.
notificationSchema.index({ workspaceId: 1, ticketId: 1, userId: 1 });
notificationSchema.index(
  { createdAt: 1 },
  { expireAfterSeconds: NOTIFICATION_RETENTION_DAYS * 86_400 },
);

export function notificationModel(connection: Connection): Model<NotificationDoc> {
  return (
    (connection.models['Notification'] as Model<NotificationDoc> | undefined) ??
    connection.model<NotificationDoc>('Notification', notificationSchema)
  );
}
