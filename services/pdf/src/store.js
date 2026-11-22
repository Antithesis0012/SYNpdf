'use strict';
const { ObjectId, GridFSBucket } = require('mongodb');

/**
 * All MongoDB access for pdf-service: the `pdfs` and `jobs` collections and
 * the two GridFS buckets. Every read and write that takes a user is scoped by
 * ownerId in the query itself, so no other user's document can ever match.
 */
function createStore(db) {
  const pdfs = db.collection('pdfs');
  const jobs = db.collection('jobs');
  const files = new GridFSBucket(db, { bucketName: 'pdf_files' });
  const thumbnails = new GridFSBucket(db, { bucketName: 'thumbnails' });

  const toId = (id) => (ObjectId.isValid(id) && String(id).length === 24 ? new ObjectId(id) : null);

  return {
    files,
    thumbnails,
    toId,

    async listByOwner(ownerId, limit) {
      return pdfs.find({ ownerId }, { projection: { textPreview: 0 } }).sort({ createdAt: -1 }).limit(limit).toArray();
    },

    async getOwned(ownerId, pdfId) {
      const _id = toId(pdfId);
      return _id ? pdfs.findOne({ _id, ownerId }) : null;
    },

    /** Insert the metadata doc and its job (status pending_enqueue) for a new upload. */
    async createPdf({ ownerId, originalName, size, gridFsId, requestId }) {
      const now = new Date();
      const doc = {
        _id: new ObjectId(), ownerId, originalName, size, gridFsId, status: 'processing',
        pageCount: null, thumbnailGridFsId: null, textPreview: null, lastPage: 1,
        createdAt: now, updatedAt: now, error: null,
      };
      await pdfs.insertOne(doc);
      await jobs.insertOne({
        pdfId: doc._id, ownerId, type: 'process-pdf', status: 'pending_enqueue', attempts: 0,
        lastError: null, streamId: null, requestId, createdAt: now, updatedAt: now, startedAt: null, finishedAt: null,
      });
      return doc;
    },

    async markJobQueued(pdfId, streamId) {
      await jobs.updateOne({ pdfId, type: 'process-pdf', status: 'pending_enqueue' }, { $set: { status: 'queued', streamId, updatedAt: new Date() } });
    },

    async updateProgress(ownerId, pdfId, lastPage) {
      const _id = toId(pdfId);
      if (!_id) return null;
      return pdfs.findOneAndUpdate({ _id, ownerId }, { $set: { lastPage, updatedAt: new Date() } }, { returnDocument: 'after' });
    },

    /** Delete metadata first (the PDF disappears at once), then the bytes and the job. */
    async deleteOwned(ownerId, pdfId) {
      const _id = toId(pdfId);
      if (!_id) return null;
      const doc = await pdfs.findOneAndDelete({ _id, ownerId });
      if (!doc) return null;
      const ignoreMissing = (p) => p.catch((err) => { if (!/FileNotFound|not found/i.test(err.message)) throw err; });
      await Promise.all([
        ignoreMissing(files.delete(doc.gridFsId)),
        doc.thumbnailGridFsId ? ignoreMissing(thumbnails.delete(doc.thumbnailGridFsId)) : null,
        jobs.deleteMany({ pdfId: _id }),
      ]);
      return doc;
    },

    /** Read a whole GridFS file into memory (only used for files below the cache item limit). */
    async readAll(bucket, id) {
      const chunks = [];
      for await (const c of bucket.openDownloadStream(id)) chunks.push(c);
      return Buffer.concat(chunks);
    },

    async ping() {
      return (await db.command({ ping: 1 })).ok === 1;
    },
  };
}

/** Internal record kept in the cache: ids as strings, dates as ISO strings. */
function toRecord(doc) {
  return {
    id: doc._id.toString(),
    ownerId: doc.ownerId,
    originalName: doc.originalName,
    size: doc.size,
    gridFsId: doc.gridFsId?.toString() ?? null,
    thumbnailGridFsId: doc.thumbnailGridFsId?.toString() ?? null,
    status: doc.status,
    pageCount: doc.pageCount ?? null,
    textPreview: doc.textPreview ?? null,
    lastPage: doc.lastPage,
    createdAt: new Date(doc.createdAt).toISOString(),
    updatedAt: new Date(doc.updatedAt).toISOString(),
    error: doc.error ?? null,
  };
}

/** What clients see: no storage ids or owner. */
function toApi(rec) {
  const { ownerId, gridFsId, thumbnailGridFsId, ...pub } = rec; // eslint-disable-line no-unused-vars
  return { ...pub, hasThumbnail: Boolean(thumbnailGridFsId) };
}

module.exports = { createStore, toRecord, toApi };
