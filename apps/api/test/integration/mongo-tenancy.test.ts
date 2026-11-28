import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { Schema, type Model } from 'mongoose';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createMongo, type MongoHandle } from '../../src/infra/mongo/connection.js';
import { markSystemSchema } from '../../src/infra/mongo/tenancy-plugin.js';
import {
  runAsSystem,
  runInTenant,
  TenantScopeError,
  toWorkspaceId,
} from '../../src/infra/tenancy/context.js';
import { silentLogger } from '../helpers/test-app.js';

const A = toWorkspaceId('01JDZ0000000000000000000AA');
const B = toWorkspaceId('01JDZ0000000000000000000BB');
const inA = <T>(fn: () => Promise<T>) => runInTenant({ workspaceId: A }, fn);
const asSystem = <T>(fn: () => Promise<T>) => runAsSystem('test fixture', fn);

interface Ticket {
  workspaceId: string;
  subject: string;
  status: string;
}

let replSet: MongoMemoryReplSet;
let mongo: MongoHandle;
let Tickets: Model<Ticket>;
let Notes: Model<Ticket>;

beforeAll(async () => {
  replSet = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  mongo = createMongo({
    uri: replSet.getUri('resolve_tenancy'),
    autoIndex: false,
    logger: silentLogger,
  });
  await mongo.connect();
  const def = {
    workspaceId: { type: String, required: true, immutable: true },
    subject: String,
    status: String,
  };
  Tickets = mongo.connection.model<Ticket>('Ticket', new Schema<Ticket>(def));
  Notes = mongo.connection.model<Ticket>('Note', new Schema<Ticket>(def));
  await asSystem(async () => {
    await Tickets.insertMany([
      { workspaceId: A, subject: 'a1', status: 'open' },
      { workspaceId: A, subject: 'a2', status: 'closed' },
      { workspaceId: B, subject: 'b1', status: 'closed' },
    ]);
    await Notes.insertMany([
      { workspaceId: A, subject: 'na', status: 'open' },
      { workspaceId: B, subject: 'nb', status: 'open' },
    ]);
  });
});

afterAll(async () => {
  await mongo.close();
  await replSet.stop();
});

describe('strictQuery throw (H2)', () => {
  it('throws on a typo in the tenant key instead of widening to all tenants', async () => {
    await expect(asSystem(() => Tickets.find({ workspaceID: A } as never).lean())).rejects.toThrow(
      /not in schema/,
    );
  });

  it('throws on a typo in a secondary key for find, updateMany and deleteMany', async () => {
    await inA(async () => {
      await expect(Tickets.find({ workspaceId: A, stauts: 'closed' } as never)).rejects.toThrow(
        /not in schema/,
      );
      await expect(
        Tickets.updateMany({ workspaceId: A, stauts: 'closed' } as never, {
          $set: { subject: 'x' },
        }),
      ).rejects.toThrow(/not in schema/);
      await expect(
        Tickets.deleteMany({ workspaceId: A, stauts: 'closed' } as never),
      ).rejects.toThrow(/not in schema/);
    });
    expect(await asSystem(() => Tickets.countDocuments({}))).toBe(3);
  });

  it('throws on unknown document fields (strict throw)', async () => {
    await expect(
      inA(() => Tickets.create({ workspaceId: A, subject: 's', priorty: 'high' } as never)),
    ).rejects.toThrow();
  });
});

describe('tenancy plugin (H4)', () => {
  it('scopes reads to the current workspace', async () => {
    const rows = await inA(() => Tickets.find({ workspaceId: A }).lean());
    expect(rows.map((r) => r.subject).sort()).toEqual(['a1', 'a2']);
    expect(await inA(() => Tickets.countDocuments({ workspaceId: A, status: 'open' }))).toBe(1);
    expect(await inA(() => Tickets.distinct('subject', { workspaceId: A }))).toHaveLength(2);
  });

  it('rejects every query op without a scope', async () => {
    await expect(Tickets.find({ workspaceId: A })).rejects.toThrow(TenantScopeError);
    await expect(Tickets.countDocuments({ workspaceId: A })).rejects.toThrow(TenantScopeError);
    await expect(
      Tickets.insertMany([{ workspaceId: A, subject: 'x', status: 'open' }]),
    ).rejects.toThrow(TenantScopeError);
  });

  it('rejects filters for another workspace, missing filters and operator objects', async () => {
    await inA(async () => {
      for (const filter of [
        { workspaceId: B },
        {},
        { subject: 'a1' },
        { workspaceId: { $in: [A, B] } },
        { workspaceId: { $ne: B } },
        { workspaceId: { $exists: true } },
        { $or: [{ workspaceId: A }, { workspaceId: B }] },
      ]) {
        await expect(Tickets.find(filter as never)).rejects.toThrow(TenantScopeError);
      }
      await expect(Tickets.findOne({ workspaceId: B })).rejects.toThrow(TenantScopeError);
      await expect(Tickets.findById('000000000000000000000000')).rejects.toThrow(TenantScopeError);
      await expect(Tickets.distinct('subject')).rejects.toThrow(TenantScopeError);
      await expect(Tickets.distinct('subject', { workspaceId: B })).rejects.toThrow(
        TenantScopeError,
      );
      await expect(Tickets.estimatedDocumentCount()).rejects.toThrow(TenantScopeError);
    });
  });

  it('rejects updates, replaces and deletes outside the workspace or that move documents', async () => {
    await inA(async () => {
      await expect(Tickets.updateMany({ workspaceId: B }, { status: 'x' })).rejects.toThrow(
        TenantScopeError,
      );
      await expect(Tickets.deleteMany({})).rejects.toThrow(TenantScopeError);
      await expect(Tickets.findOneAndDelete({ workspaceId: B })).rejects.toThrow(TenantScopeError);
      await expect(
        Tickets.updateOne({ workspaceId: A }, { $set: { workspaceId: B } }),
      ).rejects.toThrow(TenantScopeError);
      await expect(Tickets.updateOne({ workspaceId: A }, { workspaceId: B })).rejects.toThrow(
        TenantScopeError,
      );
      await expect(
        Tickets.updateOne({ workspaceId: A }, { $unset: { workspaceId: 1 } }),
      ).rejects.toThrow(TenantScopeError);
      await expect(
        Tickets.updateOne({ workspaceId: A }, [{ $set: { subject: 'p' } }]),
      ).rejects.toThrow(TenantScopeError);
      await expect(
        Tickets.replaceOne(
          { workspaceId: A, subject: 'a1' },
          { workspaceId: B, subject: 'moved', status: 'open' },
        ),
      ).rejects.toThrow(TenantScopeError);
      await expect(
        Tickets.findOneAndReplace(
          { workspaceId: A, subject: 'a1' },
          { subject: 'no-ws', status: 'open' },
        ),
      ).rejects.toThrow(TenantScopeError);
      const ok = await Tickets.updateMany(
        { workspaceId: A, status: 'closed' },
        { $set: { subject: 'a2' } },
      );
      expect(ok.matchedCount).toBe(1);
    });
    expect(await asSystem(() => Tickets.countDocuments({ workspaceId: B }))).toBe(1);
  });

  it('rejects inserts (save, create, insertMany, bulkWrite) into another workspace', async () => {
    await inA(async () => {
      await expect(
        Tickets.create({ workspaceId: B, subject: 'x', status: 'open' }),
      ).rejects.toThrow(TenantScopeError);
      await expect(
        new Tickets({ workspaceId: B, subject: 'x', status: 'open' }).save(),
      ).rejects.toThrow(TenantScopeError);
      await expect(
        Tickets.insertMany([
          { workspaceId: A, subject: 'ok', status: 'open' },
          { workspaceId: B, subject: 'x', status: 'open' },
        ]),
      ).rejects.toThrow(TenantScopeError);
      await expect(
        Tickets.bulkWrite([
          { insertOne: { document: { workspaceId: B, subject: 'x', status: 'open' } } },
        ]),
      ).rejects.toThrow(TenantScopeError);
      await expect(Tickets.bulkWrite([{ deleteMany: { filter: {} } }])).rejects.toThrow(
        TenantScopeError,
      );
      await expect(
        Tickets.bulkWrite([
          { updateMany: { filter: { workspaceId: A }, update: { $set: { workspaceId: B } } } },
        ]),
      ).rejects.toThrow(TenantScopeError);
      await expect(
        Tickets.bulkWrite([
          {
            replaceOne: {
              filter: { workspaceId: A },
              replacement: { workspaceId: B, subject: 'r', status: 'open' },
            },
          },
        ]),
      ).rejects.toThrow(TenantScopeError);
      const created = await Tickets.create({ workspaceId: A, subject: 'new', status: 'open' });
      await Tickets.bulkWrite([{ deleteOne: { filter: { workspaceId: A, _id: created._id } } }]);
    });
    expect(await asSystem(() => Tickets.countDocuments({ workspaceId: B }))).toBe(1);
  });

  it('guards aggregate pipelines including $lookup, $unionWith, $graphLookup, $facet and writes', async () => {
    await inA(async () => {
      const scoped = await Tickets.aggregate<{ n: number }>([
        { $match: { workspaceId: A } },
        { $count: 'n' },
      ]);
      expect(scoped[0]?.n).toBe(2);
      const bad: object[][] = [
        [{ $count: 'n' }],
        [{ $match: { workspaceId: { $in: [A, B] } } }],
        [
          { $match: { workspaceId: A } },
          { $lookup: { from: 'notes', localField: 'subject', foreignField: 'subject', as: 'n' } },
        ],
        [
          { $match: { workspaceId: A } },
          { $lookup: { from: 'notes', pipeline: [{ $match: { status: 'open' } }], as: 'n' } },
        ],
        [
          { $match: { workspaceId: A } },
          { $unionWith: { coll: 'notes', pipeline: [{ $match: { workspaceId: B } }] } },
        ],
        [{ $match: { workspaceId: A } }, { $unionWith: 'notes' }],
        [
          { $match: { workspaceId: A } },
          {
            $graphLookup: {
              from: 'notes',
              startWith: '$subject',
              connectFromField: 'subject',
              connectToField: 'subject',
              as: 'g',
            },
          },
        ],
        [
          { $match: { workspaceId: A } },
          {
            $facet: { leak: [{ $lookup: { from: 'notes', pipeline: [{ $match: {} }], as: 'n' } }] },
          },
        ],
        [
          { $match: { workspaceId: A } },
          {
            $lookup: {
              from: 'notes',
              pipeline: [
                { $match: { workspaceId: A } },
                { $unionWith: { coll: 'tickets', pipeline: [] } },
              ],
              as: 'n',
            },
          },
        ],
        [{ $match: { workspaceId: A } }, { $out: 'stolen' }],
        [{ $match: { workspaceId: A } }, { $merge: { into: 'stolen' } }],
      ];
      for (const pipeline of bad) {
        await expect(Tickets.aggregate(pipeline as never)).rejects.toThrow(TenantScopeError);
      }
      const joined = await Tickets.aggregate<{ n: unknown[] }>([
        { $match: { workspaceId: A, subject: 'a1' } },
        { $lookup: { from: 'notes', pipeline: [{ $match: { workspaceId: A } }], as: 'n' } },
      ]);
      expect(joined[0]?.n).toHaveLength(1);
    });
  });

  it('bans change streams on tenant models', () => {
    expect(() => Tickets.watch()).toThrow(TenantScopeError);
  });

  it('allows explicit system scope and refuses unclassified schemas', async () => {
    expect(await asSystem(() => Tickets.countDocuments({}))).toBe(3);
    expect(() => mongo.connection.model('Loose', new Schema({ name: String }))).toThrow(
      TenantScopeError,
    );
    const Counter = mongo.connection.model(
      'Counter',
      markSystemSchema(new Schema({ _id: String, seq: Number })),
    );
    await expect(Counter.countDocuments({})).resolves.toBe(0);
  });
});
