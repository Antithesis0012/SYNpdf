'use strict';
const fs = require('node:fs/promises');
const { backoffDelay } = require('./backoff');
const { tmpPathFor } = require('./pdfTools');

/**
 * Process one "process-pdf" job. Pure decision logic with all I/O injected,
 * so every path (success, retry, give up, skip) is unit tested without
 * MongoDB, Redis or poppler.
 *
 * Returns what the consumer should do with the stream message:
 *   { action: 'done' }               processed, ACK it
 *   { action: 'failed' }             gave up and marked the PDF failed, ACK it
 *   { action: 'skipped', reason }    nothing to do (deleted / already processed), ACK it
 *   { action: 'retry', delayMs }     ACK it and re-enqueue after delayMs
 *
 * Idempotent: a message delivered twice (a reclaimed message whose first
 * worker was only slow, not dead) finds the PDF already "ready" and is
 * skipped. The final update only matches while status is still
 * "processing", so two workers can never both write results.
 *
 * Attempts are counted in MongoDB (jobs.attempts), not in the message, so
 * crashes count too: a PDF that crashes the worker every time cannot loop
 * forever.
 *
 * @param {{pdfId:string, ownerId:string, requestId?:string}} msg
 * @param {object} deps  { store, tools, invalidate, logger, retry:{maxRetries,baseMs,maxMs}, tmpDir, random? }
 */
async function processJob(msg, deps) {
  const { store, tools, invalidate, retry, tmpDir } = deps;
  const log = deps.logger.child({ requestId: msg.requestId, pdfId: msg.pdfId });

  const pdf = await store.getPdf(msg.pdfId);
  if (!pdf) return { action: 'skipped', reason: 'pdf deleted' };
  if (pdf.status !== 'processing') return { action: 'skipped', reason: `already ${pdf.status}` };

  const job = await store.startAttempt(pdf);
  const maxAttempts = retry.maxRetries + 1;
  log.info({ event: 'worker.start', attempt: job.attempts, maxAttempts }, 'processing pdf');

  const giveUp = async (reason) => {
    await store.markFailed(pdf._id, reason);
    await store.finishJob(pdf._id, 'failed', reason);
    await invalidate(pdf.ownerId, msg.pdfId);
    log.warn({ event: 'worker.failed', attempt: job.attempts, reason }, 'pdf marked failed');
    return { action: 'failed' };
  };

  if (job.attempts > maxAttempts) {
    // Previous attempts crashed before they could record a result.
    return giveUp(`Gave up after ${maxAttempts} attempts`);
  }

  const file = tmpPathFor(tmpDir, msg.pdfId);
  const started = Date.now();
  try {
    await store.downloadTo(pdf.gridFsId, file);
    const pageCount = await tools.pageCount(file);
    const png = await tools.thumbnail(file);
    const textPreview = await tools.textPreview(file);

    const thumbnailId = await store.saveThumbnail(png, { pdfId: msg.pdfId, ownerId: pdf.ownerId });
    const updated = await store.markReady(pdf._id, { pageCount, thumbnailGridFsId: thumbnailId, textPreview });
    if (!updated) {
      // Deleted (or finished by another worker) while we were busy.
      await store.deleteThumbnail(thumbnailId);
      return { action: 'skipped', reason: 'pdf changed during processing' };
    }
    await store.finishJob(pdf._id, 'done', null);
    log.info({ event: 'db.write', collection: 'pdfs', op: 'ready' }, 'pdf ready');
    await invalidate(pdf.ownerId, msg.pdfId);
    log.info({ event: 'worker.done', pageCount, thumbnailBytes: png.length, latencyMs: Date.now() - started }, 'pdf processed');
    return { action: 'done' };
  } catch (err) {
    if (err.permanent) return giveUp(err.message);
    if (job.attempts >= maxAttempts) return giveUp(`Failed after ${maxAttempts} attempts: ${err.message}`);

    const delayMs = backoffDelay(job.attempts, retry, deps.random);
    await store.scheduleRetry(pdf._id, err.message);
    log.warn({ event: 'worker.retry', attempt: job.attempts, delayMs, err: err.message }, 'transient failure, retrying later');
    return { action: 'retry', delayMs };
  } finally {
    await fs.rm(file, { force: true }).catch(() => {});
  }
}

module.exports = { processJob };
