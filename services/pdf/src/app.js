'use strict';
const express = require('express');
const os = require('node:os');
const { randomUUID } = require('node:crypto');

/**
 * PHASE 1 MOCK of pdf-service.
 *
 * Exposes the final API shape (same paths, status codes and JSON fields) so the
 * gateway and the Flutter app can be built against it, but stores metadata in
 * memory and discards uploaded bytes. Phase 2 replaces this with GridFS, the
 * LRU cache and the worker queue.
 *
 * Identity: the gateway verifies the JWT and sets X-User-Id. This service is
 * only reachable on the internal Docker network, so the header is trusted.
 */

function sendError(res, status, code, message) {
  res.status(status).json({ error: { code, message, requestId: res.req?.requestId } });
}

function createApp({ logger }) {
  const app = express();
  app.disable('x-powered-by');
  // Which replica answered: in Docker the hostname is the container id. Used to
  // show load balancing (the gateway spreads requests across replicas).
  const servedBy = `pdf-service@${os.hostname()}`;
  /** pdfId -> metadata document (same fields as the Phase 2 `pdfs` collection) */
  const pdfs = new Map();

  app.use((req, res, next) => {
    req.requestId = req.get('x-request-id') || 'none';
    res.setHeader('X-Served-By', servedBy);
    req.log = logger.child({ requestId: req.requestId });
    const start = process.hrtime.bigint();
    res.on('finish', () => req.log.info({
      event: 'http.request', method: req.method, path: req.originalUrl, status: res.statusCode, userId: req.userId,
      latencyMs: Math.round(Number(process.hrtime.bigint() - start) / 1e4) / 100,
    }, 'request handled'));
    next();
  });

  app.get('/health', (_req, res) => res.json({ status: 'up', mode: 'mock' }));

  // Everything below needs a user (set by the gateway).
  app.use('/pdfs', (req, res, next) => {
    req.userId = req.get('x-user-id');
    if (!req.userId) return sendError(res, 401, 'UNAUTHORIZED', 'Missing user identity');
    next();
  });

  /** Load a PDF owned by the caller, or 404. Another user's PDF also gives 404 (do not reveal it exists). */
  const ownPdf = (req, res, next) => {
    const doc = pdfs.get(req.params.id);
    if (!doc || doc.ownerId !== req.userId) return sendError(res, 404, 'PDF_NOT_FOUND', 'PDF not found');
    req.pdf = doc;
    next();
  };

  app.get('/pdfs', (req, res) => {
    const items = [...pdfs.values()]
      .filter((p) => p.ownerId === req.userId)
      .sort((a, b) => b.createdAt - a.createdAt);
    res.json({ items });
  });

  app.post('/pdfs', (req, res) => {
    const contentType = req.get('content-type') || '';
    if (!contentType.startsWith('multipart/form-data')) {
      return sendError(res, 415, 'UNSUPPORTED_MEDIA_TYPE', 'Expected multipart/form-data with a "file" field');
    }
    // Mock: count and discard the bytes (Phase 2 streams them into GridFS).
    let size = 0;
    req.on('data', (c) => { size += c.length; });
    req.on('end', () => {
      const now = new Date();
      const id = randomUUID();
      const doc = {
        id, ownerId: req.userId, originalName: 'mock-upload.pdf', size, status: 'processing',
        pageCount: null, textPreview: null, lastPage: 1, createdAt: now, updatedAt: now, error: null,
      };
      pdfs.set(id, doc);
      // Simulate the worker finishing a moment later.
      setTimeout(() => {
        Object.assign(doc, { status: 'ready', pageCount: 1, textPreview: 'Mock PDF', updatedAt: new Date() });
      }, 2000).unref();
      res.status(202).json({ id, status: 'processing' });
    });
  });

  app.get('/pdfs/:id', ownPdf, (req, res) => res.json(req.pdf));

  app.put('/pdfs/:id/progress', express.json({ limit: '1kb' }), ownPdf, (req, res) => {
    const lastPage = req.body?.lastPage;
    if (!Number.isInteger(lastPage) || lastPage < 1) {
      return sendError(res, 400, 'VALIDATION_ERROR', '"lastPage" must be a positive integer');
    }
    req.pdf.lastPage = lastPage;
    req.pdf.updatedAt = new Date();
    res.json({ id: req.pdf.id, lastPage });
  });

  app.delete('/pdfs/:id', ownPdf, (req, res) => {
    pdfs.delete(req.pdf.id);
    res.status(204).end();
  });

  app.get('/pdfs/:id/file', ownPdf, (_req, res) => sendError(res, 501, 'NOT_IMPLEMENTED', 'File streaming arrives in Phase 2'));
  app.get('/pdfs/:id/thumbnail', ownPdf, (_req, res) => sendError(res, 501, 'NOT_IMPLEMENTED', 'Thumbnails arrive in Phase 2'));

  app.use((req, res) => sendError(res, 404, 'NOT_FOUND', `No route for ${req.method} ${req.path}`));
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, _next) => {
    if (err.type === 'entity.parse.failed') return sendError(res, 400, 'INVALID_JSON', 'Request body is not valid JSON');
    req.log.error({ event: 'pdf.error', err: err.message }, 'unhandled error');
    sendError(res, 500, 'INTERNAL', 'Internal server error');
  });

  return app;
}

module.exports = { createApp };
