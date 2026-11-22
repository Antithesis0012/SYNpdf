'use strict';
const fs = require('node:fs');
const { pipeline } = require('node:stream/promises');
const { ObjectId, GridFSBucket } = require('mongodb');

/** MongoDB access for the worker. */
function createStore(db) {
  const pdfs = db.collection('pdfs');
  const jobs = db.collection('jobs');
  const files = new GridFSBucket(db, { bucketName: 'pdf_files' });
  const thumbnails = new GridFSBucket(db, { bucketName: 'thumbnails' });
  const oid = (id) => (id instanceof ObjectId ? id : new ObjectId(String(id)));
  const now = () => new Date();

  return {
    async getPdf(pdfId) {
      if (!ObjectId.isValid(pdfId)) return null;
      return pdfs.findOne({ _id: oid(pdfId) });
    },

    /** Count this attempt in jobs.attempts (upsert in case the job doc is missing) and return the job. */
    async startAttempt(pdf) {
      return jobs.findOneAndUpdate(
        { pdfId: pdf._id, type: 'process-pdf' },
        {
          $inc: { attempts: 1 },
          $set: { status: 'processing', startedAt: now(), updatedAt: now() },
          $setOnInsert: { ownerId: pdf.ownerId, lastError: null, streamId: null, requestId: null, createdAt: now(), finishedAt: null },
        },
        { upsert: true, returnDocument: 'after' },
      );
    },

    async downloadTo(gridFsId, path) {
      await pipeline(files.openDownloadStream(oid(gridFsId)), fs.createWriteStream(path));
    },

    async saveThumbnail(png, metadata) {
      const upload = thumbnails.openUploadStream(`${metadata.pdfId}.png`, { metadata, contentType: 'image/png' });
      await new Promise((resolve, reject) => {
        upload.once('finish', resolve).once('error', reject);
        upload.end(png);
      });
      return upload.id;
    },

    async deleteThumbnail(id) {
      await thumbnails.delete(oid(id)).catch(() => {});
    },

    /** Only moves processing → ready; returns false if the PDF was deleted or already finished. */
    async markReady(pdfId, { pageCount, thumbnailGridFsId, textPreview }) {
      const r = await pdfs.updateOne(
        { _id: oid(pdfId), status: 'processing' },
        { $set: { status: 'ready', pageCount, thumbnailGridFsId, textPreview, error: null, updatedAt: now() } },
      );
      return r.modifiedCount === 1;
    },

    async markFailed(pdfId, error) {
      await pdfs.updateOne(
        { _id: oid(pdfId), status: 'processing' },
        { $set: { status: 'failed', error: String(error).slice(0, 1000), updatedAt: now() } },
      );
    },

    async finishJob(pdfId, status, lastError) {
      await jobs.updateOne(
        { pdfId: oid(pdfId), type: 'process-pdf' },
        { $set: { status, lastError: lastError ? String(lastError).slice(0, 1000) : null, finishedAt: now(), updatedAt: now() } },
      );
    },

    async scheduleRetry(pdfId, lastError) {
      await jobs.updateOne(
        { pdfId: oid(pdfId), type: 'process-pdf' },
        { $set: { status: 'retry_scheduled', lastError: String(lastError).slice(0, 1000), updatedAt: now() } },
      );
    },

    /** Jobs saved by pdf-service whose XADD failed (or that crashed in between). */
    async findUnqueued(olderThanMs, limit = 50) {
      return jobs.find({ status: 'pending_enqueue', updatedAt: { $lt: new Date(Date.now() - olderThanMs) } }).limit(limit).toArray();
    },

    async markQueued(jobId, streamId) {
      await jobs.updateOne({ _id: jobId, status: 'pending_enqueue' }, { $set: { status: 'queued', streamId, updatedAt: now() } });
    },
  };
}

module.exports = { createStore };
