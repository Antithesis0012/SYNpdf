'use strict';
const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const pino = require('pino');
const { processJob } = require('../src/processor');
const { PdfToolError } = require('../src/pdfTools');

/** In-memory stand-in for the MongoDB store; records every call. */
function fakeStore({ pdf, attemptsBefore = 0 } = {}) {
  const calls = [];
  let attempts = attemptsBefore;
  return {
    calls,
    pdf,
    async getPdf() { return this.pdf; },
    async startAttempt() { attempts++; calls.push('startAttempt'); return { attempts }; },
    async downloadTo() { calls.push('downloadTo'); },
    async saveThumbnail() { calls.push('saveThumbnail'); return 'thumb-1'; },
    async deleteThumbnail(id) { calls.push(`deleteThumbnail:${id}`); },
    markReadyResult: true,
    async markReady(_id, r) { calls.push(`markReady:${r.pageCount}`); return this.markReadyResult; },
    async markFailed(_id, reason) { calls.push(`markFailed:${reason}`); },
    async finishJob(_id, status) { calls.push(`finishJob:${status}`); },
    async scheduleRetry() { calls.push('scheduleRetry'); },
  };
}

const okTools = {
  pageCount: async () => 3,
  thumbnail: async () => Buffer.from('png'),
  textPreview: async () => 'hello',
};
const msg = { pdfId: '65f000000000000000000001', ownerId: '65f0000000000000000000aa', requestId: 'r1' };
const processingPdf = { _id: 'pdf1', ownerId: msg.ownerId, status: 'processing', gridFsId: 'g1' };

describe('processJob', () => {
  let invalidated;
  const deps = (store, tools = okTools) => ({
    store, tools, logger: pino({ level: 'silent' }), tmpDir: os.tmpdir(),
    retry: { maxRetries: 3, baseMs: 1000, maxMs: 30000 }, random: () => 0,
    invalidate: async (owner, id) => { invalidated.push(`${owner}/${id}`); },
  });
  beforeEach(() => { invalidated = []; });

  test('success: thumbnail + metadata saved, job done, cache invalidated', async () => {
    const store = fakeStore({ pdf: processingPdf });
    const out = await processJob(msg, deps(store));
    assert.deepEqual(out, { action: 'done' });
    assert.deepEqual(store.calls, ['startAttempt', 'downloadTo', 'saveThumbnail', 'markReady:3', 'finishJob:done']);
    assert.deepEqual(invalidated, [`${msg.ownerId}/${msg.pdfId}`]);
  });

  test('deleted PDF is skipped without touching anything', async () => {
    const store = fakeStore({ pdf: null });
    assert.equal((await processJob(msg, deps(store))).action, 'skipped');
    assert.deepEqual(store.calls, []);
  });

  test('duplicate delivery of an already-ready PDF is skipped (idempotent)', async () => {
    const store = fakeStore({ pdf: { ...processingPdf, status: 'ready' } });
    const out = await processJob(msg, deps(store));
    assert.equal(out.action, 'skipped');
    assert.match(out.reason, /already ready/);
    assert.deepEqual(store.calls, []);
  });

  test('transient failure schedules a retry with exponential backoff', async () => {
    const flaky = { ...okTools, pageCount: async () => { throw new Error('ECONNRESET'); } };
    const store = fakeStore({ pdf: processingPdf });
    assert.deepEqual(await processJob(msg, deps(store, flaky)), { action: 'retry', delayMs: 500 }); // attempt 1: 1s × [0.5, 1]
    assert.ok(store.calls.includes('scheduleRetry'));
    const store3 = fakeStore({ pdf: processingPdf, attemptsBefore: 2 });
    assert.deepEqual(await processJob(msg, deps(store3, flaky)), { action: 'retry', delayMs: 2000 }); // attempt 3: 4s × 0.5
  });

  test('gives up after max retries (1 + 3 attempts) and marks the PDF failed', async () => {
    const flaky = { ...okTools, pageCount: async () => { throw new Error('ECONNRESET'); } };
    const store = fakeStore({ pdf: processingPdf, attemptsBefore: 3 }); // this is attempt 4
    assert.deepEqual(await processJob(msg, deps(store, flaky)), { action: 'failed' });
    assert.ok(store.calls.some((c) => c.startsWith('markFailed:Failed after 4 attempts')));
    assert.ok(store.calls.includes('finishJob:failed'));
    assert.equal(invalidated.length, 1); // the app must see "failed"
  });

  test('a permanent error (corrupt PDF) fails at once, without retrying', async () => {
    const bad = { ...okTools, pageCount: async () => { throw new PdfToolError('Could not read PDF: Syntax Error', { permanent: true }); } };
    const store = fakeStore({ pdf: processingPdf });
    assert.deepEqual(await processJob(msg, deps(store, bad)), { action: 'failed' });
    assert.ok(store.calls.includes('markFailed:Could not read PDF: Syntax Error'));
    assert.ok(!store.calls.includes('scheduleRetry'));
  });

  test('a job that crashed workers too many times is failed before running again', async () => {
    const store = fakeStore({ pdf: processingPdf, attemptsBefore: 4 }); // 5th start > 4 allowed
    assert.deepEqual(await processJob(msg, deps(store)), { action: 'failed' });
    assert.ok(!store.calls.includes('downloadTo'));
  });

  test('PDF deleted while processing: the new thumbnail is cleaned up', async () => {
    const store = fakeStore({ pdf: processingPdf });
    store.markReadyResult = false;
    const out = await processJob(msg, deps(store));
    assert.equal(out.action, 'skipped');
    assert.ok(store.calls.includes('deleteThumbnail:thumb-1'));
    assert.ok(!store.calls.includes('finishJob:done'));
  });
});
