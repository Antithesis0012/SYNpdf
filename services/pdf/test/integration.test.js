'use strict';
/**
 * pdf-service against a real MongoDB (GridFS) and Redis. Skipped if either is
 * unreachable. To run:
 *
 *   docker run --rm -d --name t-mongo -p 27099:27017 mongo:7
 *   docker run --rm -d --name t-redis -p 6399:6379 redis:7-alpine
 *   npm test
 *
 * Two app instances ("replicas") share the database and Redis, as in docker
 * compose, so cross-replica cache invalidation is tested for real.
 */
const { test, describe, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { MongoClient, ObjectId } = require('mongodb');
const Redis = require('ioredis');
const pino = require('pino');
const { createApp } = require('../src/app');
const { createStore } = require('../src/store');
const { createQueue } = require('../src/queue');
const { LRUCache } = require('../src/cache/lruCache');
const { TieredCache } = require('../src/cache/tieredCache');

const MONGO_URL = process.env.TEST_MONGO_URL || 'mongodb://localhost:27099';
const REDIS_URL = process.env.TEST_REDIS_URL || 'redis://localhost:6399';
const RUN = `t${Date.now()}`;

const ALICE = new ObjectId().toHexString();
const BOB = new ObjectId().toHexString();
const PDF = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(3000, 'x'), Buffer.from('\n%%EOF\n')]);

let available = false;
let mongo; let db; const redisClients = []; const servers = []; const replicas = [];

async function reachable() {
  const m = new MongoClient(MONGO_URL, { serverSelectionTimeoutMS: 1500 });
  const r = new Redis(REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 0, retryStrategy: () => null });
  r.on('error', () => {});
  try {
    await m.connect(); await r.connect(); await r.ping();
    return true;
  } catch {
    return false;
  } finally {
    await m.close().catch(() => {}); r.disconnect();
  }
}

function redis() {
  const r = new Redis(REDIS_URL, { maxRetriesPerRequest: 1 });
  redisClients.push(r);
  return r;
}

/** Start one pdf-service instance; returns { url, cache }. */
async function startReplica(name) {
  const config = {
    maxUploadBytes: 64 * 1024, listLimit: 100,
    queue: { stream: `${RUN}:jobs`, group: 'g', maxLen: 1000 },
  };
  const store = createStore(db);
  const queue = createQueue(redis(), config.queue);
  await queue.ensureGroup();
  const cache = new TieredCache({
    lru: new LRUCache({ maxBytes: 1024 * 1024, maxItemBytes: 512 * 1024 }),
    redis: redis(), sub: redis(), logger: pino({ level: 'silent' }),
    ttl: { l1TtlMs: 30000, l2TtlSec: 60 }, channel: `${RUN}:inval`, instanceId: name,
  });
  await cache.start();
  const app = createApp({
    config, logger: pino({ level: 'silent' }), store, cache, queue,
    checkDeps: async () => ({ mongo: 'up' }),
  });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  return { url: `http://127.0.0.1:${server.address().port}`, cache, queue };
}

function upload(base, user, body, { filename = 'doc.pdf', type = 'application/pdf' } = {}) {
  const form = new FormData();
  form.append('file', new Blob([body], { type }), filename);
  return fetch(`${base}/pdfs`, { method: 'POST', headers: { 'x-user-id': user }, body: form });
}
const get = (base, user, path, headers = {}) => fetch(base + path, { headers: { 'x-user-id': user, ...headers } });

describe('pdf-service with MongoDB + Redis', () => {
  before(async () => {
    available = await reachable();
    if (!available) return;
    mongo = await MongoClient.connect(MONGO_URL);
    db = mongo.db(`synpdf_${RUN}`);
    replicas.push(await startReplica('A'), await startReplica('B'));
  });

  after(async () => {
    for (const s of servers) { s.closeAllConnections?.(); s.close(); }
    for (const r of redisClients) r.disconnect();
    if (db) await db.dropDatabase().catch(() => {});
    await mongo?.close();
  });

  const skip = (t) => { if (!available) { t.skip('MongoDB/Redis not reachable'); return true; } return false; };

  let pdfId;

  test('upload stores the file in GridFS, inserts metadata + job, enqueues, returns 202', async (t) => {
    if (skip(t)) return;
    const [A] = replicas;
    const r = await upload(A.url, ALICE, PDF, { filename: '../../etc/My Notes.pdf' });
    assert.equal(r.status, 202);
    const body = await r.json();
    assert.equal(body.status, 'processing');
    pdfId = body.id;

    const doc = await db.collection('pdfs').findOne({ _id: new ObjectId(pdfId) });
    assert.equal(doc.ownerId, ALICE);
    assert.equal(doc.size, PDF.length);
    assert.equal(doc.originalName, 'My Notes.pdf'); // path stripped
    const file = await db.collection('pdf_files.files').findOne({ _id: doc.gridFsId });
    assert.equal(file.length, PDF.length);
    const job = await db.collection('jobs').findOne({ pdfId: doc._id });
    assert.equal(job.status, 'queued');
    assert.match(job.streamId, /^\d+-\d+$/);
    const info = await A.queue.info();
    assert.equal(info.length, 1);
  });

  test('rejects non-PDF content even when labelled application/pdf (415)', async (t) => {
    if (skip(t)) return;
    const r = await upload(replicas[0].url, ALICE, Buffer.from('hello, not a pdf'));
    assert.equal(r.status, 415);
    assert.equal((await r.json()).error.code, 'NOT_A_PDF');
  });

  test('rejects files over the size limit (413) and leaves no partial file behind', async (t) => {
    if (skip(t)) return;
    const before = await db.collection('pdf_files.files').countDocuments();
    const big = Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(100 * 1024)]);
    const r = await upload(replicas[0].url, ALICE, big);
    assert.equal(r.status, 413);
    assert.equal((await r.json()).error.code, 'FILE_TOO_LARGE');
    assert.equal(await db.collection('pdf_files.files').countDocuments(), before);
  });

  test('missing file field gives 400, non-multipart gives 415', async (t) => {
    if (skip(t)) return;
    const form = new FormData(); form.append('other', 'x');
    let r = await fetch(`${replicas[0].url}/pdfs`, { method: 'POST', headers: { 'x-user-id': ALICE }, body: form });
    assert.equal(r.status, 400);
    r = await fetch(`${replicas[0].url}/pdfs`, { method: 'POST', headers: { 'x-user-id': ALICE, 'content-type': 'application/json' }, body: '{}' });
    assert.equal(r.status, 415);
  });

  test('list: miss, then L1 hit on the same replica, L2 hit on the other', async (t) => {
    if (skip(t)) return;
    const [A, B] = replicas;
    let r = await get(A.url, ALICE, '/pdfs');
    assert.equal(r.headers.get('x-cache'), 'MISS');
    const { items } = await r.json();
    assert.equal(items.length, 1);
    assert.equal(items[0].id, pdfId);
    assert.equal(items[0].gridFsId, undefined); // storage ids are not exposed
    r = await get(A.url, ALICE, '/pdfs');
    assert.equal(r.headers.get('x-cache'), 'HIT-L1');
    r = await get(B.url, ALICE, '/pdfs');
    assert.equal(r.headers.get('x-cache'), 'HIT-L2');
  });

  test('users only ever see their own PDFs', async (t) => {
    if (skip(t)) return;
    const [A] = replicas;
    assert.deepEqual((await (await get(A.url, BOB, '/pdfs')).json()).items, []);
    for (const path of [`/pdfs/${pdfId}`, `/pdfs/${pdfId}/file`, `/pdfs/${pdfId}/thumbnail`]) {
      const r = await get(A.url, BOB, path);
      assert.equal(r.status, 404, path);
    }
    const del = await fetch(`${A.url}/pdfs/${pdfId}`, { method: 'DELETE', headers: { 'x-user-id': BOB } });
    assert.equal(del.status, 404);
    assert.equal((await get(A.url, BOB, '/pdfs/not-an-id')).status, 404);
  });

  test('file download: full, ranged (206), suffix, unsatisfiable (416), ETag 304, served from cache', async (t) => {
    if (skip(t)) return;
    const [A] = replicas;
    let r = await get(A.url, ALICE, `/pdfs/${pdfId}/file`);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'application/pdf');
    assert.equal(r.headers.get('accept-ranges'), 'bytes');
    assert.ok(Buffer.from(await r.arrayBuffer()).equals(PDF));

    r = await get(A.url, ALICE, `/pdfs/${pdfId}/file`, { range: 'bytes=0-4' });
    assert.equal(r.status, 206);
    assert.equal(r.headers.get('content-range'), `bytes 0-4/${PDF.length}`);
    assert.equal(r.headers.get('x-cache'), 'HIT-L1');
    assert.equal(Buffer.from(await r.arrayBuffer()).toString(), '%PDF-');

    r = await get(A.url, ALICE, `/pdfs/${pdfId}/file`, { range: 'bytes=-7' });
    assert.equal(Buffer.from(await r.arrayBuffer()).toString(), '\n%%EOF\n');

    r = await get(A.url, ALICE, `/pdfs/${pdfId}/file`, { range: `bytes=${PDF.length}-` });
    assert.equal(r.status, 416);
    assert.equal(r.headers.get('content-range'), `bytes */${PDF.length}`);

    const etag = r.headers.get('etag');
    r = await get(A.url, ALICE, `/pdfs/${pdfId}/file`, { 'if-none-match': etag });
    assert.equal(r.status, 304);
  });

  test('thumbnail is 404 THUMBNAIL_NOT_READY while processing', async (t) => {
    if (skip(t)) return;
    const r = await get(replicas[0].url, ALICE, `/pdfs/${pdfId}/thumbnail`);
    assert.equal(r.status, 404);
    assert.equal((await r.json()).error.code, 'THUMBNAIL_NOT_READY');
  });

  test('progress update on replica B invalidates replica A\'s cached copy (pub/sub)', async (t) => {
    if (skip(t)) return;
    const [A, B] = replicas;
    await get(A.url, ALICE, `/pdfs/${pdfId}`); // warm A's L1
    assert.equal((await get(A.url, ALICE, `/pdfs/${pdfId}`)).headers.get('x-cache'), 'HIT-L1');

    const r = await fetch(`${B.url}/pdfs/${pdfId}/progress`, {
      method: 'PUT', headers: { 'x-user-id': ALICE, 'content-type': 'application/json' }, body: JSON.stringify({ lastPage: 9 }),
    });
    assert.equal(r.status, 200);
    await new Promise((res) => setTimeout(res, 100)); // let the pub/sub message arrive

    const after = await get(A.url, ALICE, `/pdfs/${pdfId}`);
    assert.equal(after.headers.get('x-cache'), 'MISS');
    assert.equal((await after.json()).lastPage, 9);
    assert.ok(A.cache.stats().l2.invalidationsReceived >= 1);
  });

  test('progress validation', async (t) => {
    if (skip(t)) return;
    for (const body of [{ lastPage: 0 }, { lastPage: 1.5 }, { lastPage: '3' }, {}]) {
      const r = await fetch(`${replicas[0].url}/pdfs/${pdfId}/progress`, {
        method: 'PUT', headers: { 'x-user-id': ALICE, 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      assert.equal(r.status, 400, JSON.stringify(body));
    }
  });

  test('delete removes metadata, GridFS bytes, the job and every cached copy', async (t) => {
    if (skip(t)) return;
    const [A, B] = replicas;
    await get(B.url, ALICE, '/pdfs'); // cache the list on B too
    const doc = await db.collection('pdfs').findOne({ _id: new ObjectId(pdfId) });
    const r = await fetch(`${A.url}/pdfs/${pdfId}`, { method: 'DELETE', headers: { 'x-user-id': ALICE } });
    assert.equal(r.status, 204);
    await new Promise((res) => setTimeout(res, 100));

    assert.equal(await db.collection('pdfs').countDocuments({ _id: doc._id }), 0);
    assert.equal(await db.collection('pdf_files.files').countDocuments({ _id: doc.gridFsId }), 0);
    assert.equal(await db.collection('pdf_files.chunks').countDocuments({ files_id: doc.gridFsId }), 0);
    assert.equal(await db.collection('jobs').countDocuments({ pdfId: doc._id }), 0);
    assert.equal((await get(A.url, ALICE, `/pdfs/${pdfId}/file`)).status, 404); // file bytes not served from a stale L1
    assert.deepEqual((await (await get(B.url, ALICE, '/pdfs')).json()).items, []);
  });
});
