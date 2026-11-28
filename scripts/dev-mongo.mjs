#!/usr/bin/env node
// Runs a real mongod in user space (no Docker, no sudo) as a single-node replica set,
// using the binary that mongodb-memory-server downloads and caches. Data persists in
// .data/mongo (gitignored). Env: DEV_MONGO_PORT (27018), DEV_MONGO_DBPATH, MONGOMS_VERSION.
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const port = Number(process.env.DEV_MONGO_PORT ?? 27018);
const dbPath = resolve(root, process.env.DEV_MONGO_DBPATH ?? '.data/mongo');
const replSet = 'rs0';
process.env.MONGOMS_VERSION ??= '7.0.24';

// mongodb-memory-server and mongoose (which bundles the driver) are API dependencies.
const require = createRequire(resolve(root, 'apps/api/package.json'));
const { MongoBinary } = require('mongodb-memory-server');
const { MongoClient } = require('mongoose').mongo;

const log = (msg) => process.stdout.write(`[dev-mongo] ${msg}\n`);

mkdirSync(dbPath, { recursive: true });
const binary = await MongoBinary.getPath();
log(`mongod ${process.env.MONGOMS_VERSION} at ${binary}`);
log(`dbpath ${dbPath}, port ${port}, replSet ${replSet}`);

const child = spawn(
  binary,
  [
    '--port',
    String(port),
    '--bind_ip',
    '127.0.0.1',
    '--dbpath',
    dbPath,
    '--replSet',
    replSet,
    '--quiet',
  ],
  { stdio: ['ignore', 'ignore', 'inherit'] },
);

let stopping = false;
const stop = (signal) => {
  stopping = true;
  child.kill(signal);
};
process.on('SIGINT', () => stop('SIGINT'));
process.on('SIGTERM', () => stop('SIGTERM'));
child.on('exit', (code, signal) => {
  if (!stopping) log(`mongod exited unexpectedly (code ${code}, signal ${signal})`);
  process.exit(stopping ? 0 : (code ?? 1));
});

async function initiateReplicaSet() {
  const uri = `mongodb://127.0.0.1:${port}/?directConnection=true`;
  for (let attempt = 1; attempt <= 60; attempt++) {
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 1000 });
    try {
      await client.connect();
      const admin = client.db('admin');
      try {
        await admin.command({ replSetGetStatus: 1 });
      } catch (err) {
        if (err?.codeName !== 'NotYetInitialized') throw err;
        await admin.command({
          replSetInitiate: { _id: replSet, members: [{ _id: 0, host: `127.0.0.1:${port}` }] },
        });
        log('replica set initiated');
      }
      for (let i = 0; i < 60; i++) {
        const hello = await admin.command({ hello: 1 });
        if (hello.isWritablePrimary) {
          log(
            `ready: mongodb://127.0.0.1:${port}/resolve?replicaSet=${replSet}&directConnection=true`,
          );
          return;
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      throw new Error('node did not become primary');
    } catch (err) {
      if (attempt === 60) throw err;
      await new Promise((r) => setTimeout(r, 500));
    } finally {
      await client.close();
    }
  }
}

initiateReplicaSet().catch((err) => {
  log(`replica set setup failed: ${err.message}`);
  stop('SIGTERM');
});
