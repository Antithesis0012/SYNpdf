'use strict';
const express = require('express');
const os = require('node:os');
const { HttpError, sendError } = require('./errors');
const { receivePdfUpload } = require('./upload');
const { parseRange } = require('./range');
const { toRecord, toApi } = require('./store');
const keys = require('./cache/keys');
const { Metrics } = require('./metrics');

/**
 * pdf-service HTTP API. Identity comes from X-User-Id, which only the gateway
 * can set: it verifies the JWT and overwrites anything the client sent.
 *
 * @param {object} deps
 * @param {object} deps.config
 * @param {import('pino').Logger} deps.logger
 * @param {ReturnType<import('./store').createStore>} deps.store
 * @param {import('./cache/tieredCache').TieredCache} deps.cache
 * @param {ReturnType<import('./queue').createQueue>} deps.queue
 * @param {import('./requestLog').RequestLogWriter} [deps.requestLog]
 * @param {() => Promise<object>} deps.checkDeps   dependency status for /health
 */
function createApp({ config, logger, store, cache, queue, requestLog, checkDeps }) {
  const app = express();
  app.disable('x-powered-by');
  app.disable('etag'); // we set our own ETags where they make sense
  // Which replica answered: in Docker the hostname is the container id.
  const servedBy = `pdf-service@${os.hostname()}`;
  const metrics = new Metrics('pdf-service');
  app.use(metrics.middleware());

  // Request context, access log, request_logs entry.
  app.use((req, res, next) => {
    req.requestId = req.get('x-request-id') || 'none';
    req.log = logger.child({ requestId: req.requestId });
    res.setHeader('X-Served-By', servedBy);
    const start = process.hrtime.bigint();
    res.on('finish', () => {
      const latencyMs = Math.round(Number(process.hrtime.bigint() - start) / 1e4) / 100;
      req.log.info({
        event: 'http.request', method: req.method, path: req.originalUrl, status: res.statusCode,
        userId: req.userId, cache: res.locals.cacheSource, latencyMs,
      }, 'request handled');
      if (requestLog && req.path !== '/health') {
        requestLog.add({
          requestId: req.requestId, userId: req.userId, method: req.method, path: req.originalUrl,
          status: res.statusCode, latencyMs,
          cacheHit: res.locals.cacheSource ? res.locals.cacheSource !== 'db' : null,
        });
      }
    });
    next();
  });

  /** Record which cache layer answered, for logs, request_logs and the X-Cache header. */
  const markCache = (req, res, key, source) => {
    // A route may consult several keys; report the "worst" (db < l2 < l1).
    const rank = { db: 0, l2: 1, l1: 2 };
    if (!res.locals.cacheSource || rank[source] < rank[res.locals.cacheSource]) res.locals.cacheSource = source;
    res.setHeader('X-Cache', { l1: 'HIT-L1', l2: 'HIT-L2', db: 'MISS' }[res.locals.cacheSource]);
    metrics.inc(source === 'db' ? 'cache_miss' : `cache_hit_${source}`);
    req.log.info({ event: source === 'db' ? 'cache.miss' : 'cache.hit', key, layer: source }, 'cache lookup');
  };

  app.get('/health', async (_req, res) => {
    const deps = await checkDeps();
    // MongoDB is essential. Redis is not: without the cache we are slower,
    // and without the queue, uploads wait in pending_enqueue for the sweeper.
    const up = deps.mongo === 'up';
    res.status(up ? 200 : 503).json({ status: up ? 'up' : 'down', ...deps, cache: cache.stats() });
  });

  app.get('/metrics', async (_req, res) => {
    const queueInfo = await queue.info().catch((err) => ({ error: err.message }));
    res.json(metrics.snapshot({ cache: cache.stats(), queue: queueInfo }));
  });

  app.use('/pdfs', (req, res, next) => {
    req.userId = req.get('x-user-id');
    if (!req.userId || !/^[a-f0-9]{24}$/.test(req.userId)) {
      return sendError(res, 401, 'UNAUTHORIZED', 'Missing user identity');
    }
    next();
  });

  /** Metadata record for one of the caller's PDFs (cached), or a 404. */
  async function loadOwnRecord(req, res) {
    const key = keys.metaKey(req.userId, req.params.id);
    const { value, source } = await cache.getJson(key, async () => {
      const doc = await store.getOwned(req.userId, req.params.id);
      return doc ? toRecord(doc) : null;
    });
    if (!value) throw new HttpError(404, 'PDF_NOT_FOUND', 'PDF not found');
    markCache(req, res, key, source);
    return value;
  }

  // GET /pdfs: the caller's PDFs, newest first.
  app.get('/pdfs', async (req, res) => {
    const key = keys.listKey(req.userId);
    const { value, source } = await cache.getJson(key, async () => {
      const docs = await store.listByOwner(req.userId, config.listLimit);
      return docs.map((d) => toApi(toRecord(d)));
    });
    markCache(req, res, key, source);
    res.json({ items: value });
  });

  // POST /pdfs: upload, then 202 while the worker processes it.
  app.post('/pdfs', async (req, res) => {
    const declared = Number(req.get('content-length'));
    if (declared && declared > config.maxUploadBytes + 1024 * 1024) {
      // Clearly too big: refuse without writing anything, but drain the body
      // first so the client sees the 413 instead of a connection reset.
      req.resume();
      await new Promise((r) => { req.on('end', r); req.on('close', r); });
      throw new HttpError(413, 'FILE_TOO_LARGE', `PDF must be at most ${Math.round(config.maxUploadBytes / 1048576)} MB`);
    }

    const file = await receivePdfUpload(req, { bucket: store.files, maxBytes: config.maxUploadBytes, ownerId: req.userId });

    let doc;
    try {
      doc = await store.createPdf({ ownerId: req.userId, ...file, requestId: req.requestId });
    } catch (err) {
      await store.files.delete(file.gridFsId).catch(() => {});
      throw err;
    }
    const pdfId = doc._id.toString();
    metrics.inc('uploads');
    req.log.info({ event: 'db.write', collection: 'pdfs', op: 'insert', pdfId, size: file.size }, 'pdf stored');

    try {
      const streamId = await queue.enqueue({ pdfId, ownerId: req.userId, requestId: req.requestId });
      await store.markJobQueued(doc._id, streamId);
      metrics.inc('jobs_enqueued');
      req.log.info({ event: 'queue.push', pdfId, streamId }, 'job queued');
    } catch (err) {
      // The PDF is safely stored; the worker's sweeper will enqueue it later.
      metrics.inc('jobs_enqueue_failed');
      req.log.warn({ event: 'queue.push_failed', pdfId, err: err.message }, 'queue unavailable, job left for the sweeper');
    }

    await cache.invalidate([keys.listKey(req.userId)]);
    res.status(202).json({ id: pdfId, status: 'processing' });
  });

  // GET /pdfs/:id: metadata and processing status.
  app.get('/pdfs/:id', async (req, res) => {
    res.json(toApi(await loadOwnRecord(req, res)));
  });

  // GET /pdfs/:id/file: the PDF itself, with Range support.
  app.get('/pdfs/:id/file', async (req, res) => {
    const rec = await loadOwnRecord(req, res);
    const etag = `"${rec.gridFsId}"`; // a stored file never changes
    res.setHeader('Accept-Ranges', 'bytes');
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(rec.originalName)}`);

    if (req.get('if-none-match') === etag) return res.status(304).end();

    const range = parseRange(req.get('range'), rec.size);
    if (range.type === 'unsatisfiable') {
      res.setHeader('Content-Range', `bytes */${rec.size}`);
      throw new HttpError(416, 'RANGE_NOT_SATISFIABLE', `File is ${rec.size} bytes`);
    }
    const partial = range.type === 'range';
    const start = partial ? range.start : 0;
    const end = partial ? range.end : rec.size - 1;
    res.status(partial ? 206 : 200);
    if (partial) res.setHeader('Content-Range', `bytes ${start}-${end}/${rec.size}`);
    res.setHeader('Content-Length', String(end - start + 1));

    const gridFsId = store.toId(rec.gridFsId);
    if (rec.size <= cache.lru.maxItemBytes) {
      // Small enough to cache: repeated opens (and the many Range requests a
      // viewer makes) are served from memory.
      const key = keys.fileKey(req.userId, rec.id);
      const { value, source } = await cache.getBuffer(key, () => store.readAll(store.files, gridFsId));
      markCache(req, res, key, source);
      return res.end(value.subarray(start, end + 1));
    }

    // Large file: stream just the requested bytes from GridFS (end is exclusive there).
    markCache(req, res, keys.fileKey(req.userId, rec.id), 'db');
    const stream = store.files.openDownloadStream(gridFsId, { start, end: end + 1 });
    stream.on('error', (err) => {
      req.log.error({ event: 'pdf.stream_error', err: err.message }, 'GridFS stream failed');
      res.destroy(err);
    });
    stream.pipe(res);
  });

  // GET /pdfs/:id/thumbnail: PNG of page 1, once the worker has made it.
  app.get('/pdfs/:id/thumbnail', async (req, res) => {
    const rec = await loadOwnRecord(req, res);
    if (!rec.thumbnailGridFsId) {
      const why = rec.status === 'failed' ? 'Processing failed, no thumbnail' : 'Thumbnail not ready yet';
      throw new HttpError(404, 'THUMBNAIL_NOT_READY', why);
    }
    const etag = `"${rec.thumbnailGridFsId}"`;
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'private, max-age=86400');
    if (req.get('if-none-match') === etag) return res.status(304).end();

    const key = keys.thumbKey(req.userId, rec.id);
    const { value, source } = await cache.getBuffer(key, () => store.readAll(store.thumbnails, store.toId(rec.thumbnailGridFsId)));
    markCache(req, res, key, source);
    res.type('image/png').send(value);
  });

  // PUT /pdfs/:id/progress: save the reading position (cloud sync).
  app.put('/pdfs/:id/progress', express.json({ limit: '1kb' }), async (req, res) => {
    const lastPage = req.body?.lastPage;
    if (!Number.isInteger(lastPage) || lastPage < 1) {
      throw new HttpError(400, 'VALIDATION_ERROR', '"lastPage" must be a positive integer');
    }
    const current = await loadOwnRecord(req, res);
    if (current.pageCount && lastPage > current.pageCount) {
      throw new HttpError(400, 'VALIDATION_ERROR', `"lastPage" must be at most ${current.pageCount}`);
    }
    const doc = await store.updateProgress(req.userId, req.params.id, lastPage);
    if (!doc) throw new HttpError(404, 'PDF_NOT_FOUND', 'PDF not found');
    req.log.info({ event: 'db.write', collection: 'pdfs', op: 'progress', pdfId: req.params.id, lastPage }, 'progress saved');
    await cache.invalidate([keys.metaKey(req.userId, req.params.id), keys.listKey(req.userId)]);
    res.json({ id: req.params.id, lastPage: doc.lastPage, updatedAt: doc.updatedAt.toISOString() });
  });

  // DELETE /pdfs/:id: file, thumbnail, metadata and job, then every cached copy.
  app.delete('/pdfs/:id', async (req, res) => {
    const doc = await store.deleteOwned(req.userId, req.params.id);
    if (!doc) throw new HttpError(404, 'PDF_NOT_FOUND', 'PDF not found');
    req.log.info({ event: 'db.write', collection: 'pdfs', op: 'delete', pdfId: req.params.id }, 'pdf deleted');
    await cache.invalidate(keys.allKeysFor(req.userId, req.params.id));
    res.status(204).end();
  });

  app.use((req, res) => sendError(res, 404, 'NOT_FOUND', `No route for ${req.method} ${req.path}`));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    if (err instanceof HttpError) return sendError(res, err.status, err.code, err.message);
    if (err.type === 'entity.parse.failed') return sendError(res, 400, 'INVALID_JSON', 'Request body is not valid JSON');
    if (err.type === 'entity.too.large') return sendError(res, 413, 'PAYLOAD_TOO_LARGE', 'Request body too large');
    req.log.error({ event: 'pdf.error', err: err.message, stack: err.stack }, 'unhandled error');
    return sendError(res, 500, 'INTERNAL', 'Internal server error');
  });

  return app;
}

module.exports = { createApp };
