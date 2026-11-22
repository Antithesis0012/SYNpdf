'use strict';
/**
 * Initial schema: $jsonSchema validators and indexes for every collection.
 *
 * Validators make MongoDB itself reject malformed documents (a missing
 * ownerId, an unknown status, a negative page number), so a bug in one
 * service cannot quietly corrupt data that other services read.
 *
 * `up` is safe to run on a database that already has these collections
 * (e.g. `users` from Phase 1): existing collections get the validator via
 * collMod, and createIndex with an identical spec is a no-op.
 */

const OBJECT_ID_HEX = '^[a-f0-9]{24}$';
const nullable = (type) => [].concat(type, 'null');

const SCHEMAS = {
  users: {
    bsonType: 'object',
    required: ['email', 'passwordHash', 'name', 'createdAt'],
    additionalProperties: false,
    properties: {
      _id: { bsonType: 'objectId' },
      email: { bsonType: 'string', maxLength: 254, pattern: '^[^\\s@]+@[^\\s@]+\\.[^\\s@]+$', description: 'lower-cased, unique' },
      passwordHash: { bsonType: 'string', minLength: 20, description: 'bcrypt hash, never the password' },
      name: { bsonType: 'string', minLength: 1, maxLength: 100 },
      createdAt: { bsonType: 'date' },
    },
  },

  pdfs: {
    bsonType: 'object',
    required: ['ownerId', 'originalName', 'size', 'gridFsId', 'status', 'lastPage', 'createdAt', 'updatedAt'],
    additionalProperties: false,
    properties: {
      _id: { bsonType: 'objectId' },
      ownerId: { bsonType: 'string', pattern: OBJECT_ID_HEX, description: 'users._id as hex (the JWT sub)' },
      originalName: { bsonType: 'string', minLength: 1, maxLength: 255 },
      size: { bsonType: 'number', minimum: 1, maximum: 52428800, description: 'bytes, max 50 MB' },
      gridFsId: { bsonType: 'objectId', description: 'file in the pdf_files GridFS bucket' },
      status: { enum: ['processing', 'ready', 'failed'] },
      pageCount: { bsonType: nullable('number'), minimum: 0 },
      thumbnailGridFsId: { bsonType: nullable('objectId'), description: 'PNG of page 1 in the thumbnails bucket' },
      textPreview: { bsonType: nullable('string'), maxLength: 2000 },
      lastPage: { bsonType: 'number', minimum: 1, description: 'reading position, synced across devices' },
      createdAt: { bsonType: 'date' },
      updatedAt: { bsonType: 'date' },
      error: { bsonType: nullable('string'), maxLength: 1000 },
    },
  },

  jobs: {
    bsonType: 'object',
    required: ['pdfId', 'ownerId', 'type', 'status', 'attempts', 'createdAt', 'updatedAt'],
    additionalProperties: false,
    properties: {
      _id: { bsonType: 'objectId' },
      pdfId: { bsonType: 'objectId' },
      ownerId: { bsonType: 'string', pattern: OBJECT_ID_HEX },
      type: { enum: ['process-pdf'] },
      status: {
        enum: ['pending_enqueue', 'queued', 'processing', 'retry_scheduled', 'done', 'failed'],
        description: 'pending_enqueue = saved but not yet on the stream (swept and re-sent)',
      },
      attempts: { bsonType: 'number', minimum: 0 },
      lastError: { bsonType: nullable('string'), maxLength: 1000 },
      streamId: { bsonType: nullable('string'), description: 'Redis stream entry id of the latest enqueue' },
      requestId: { bsonType: nullable('string'), description: 'upload request, for end-to-end tracing' },
      createdAt: { bsonType: 'date' },
      updatedAt: { bsonType: 'date' },
      startedAt: { bsonType: nullable('date') },
      finishedAt: { bsonType: nullable('date') },
    },
  },

  request_logs: {
    bsonType: 'object',
    required: ['service', 'requestId', 'method', 'path', 'status', 'latencyMs', 'timestamp'],
    additionalProperties: false,
    properties: {
      _id: { bsonType: 'objectId' },
      service: { bsonType: 'string' },
      requestId: { bsonType: 'string' },
      userId: { bsonType: nullable('string') },
      method: { bsonType: 'string' },
      path: { bsonType: 'string', maxLength: 2048 },
      status: { bsonType: 'number' },
      latencyMs: { bsonType: 'number', minimum: 0 },
      cacheHit: { bsonType: nullable('bool'), description: 'null when the route does not use the cache' },
      timestamp: { bsonType: 'date' },
    },
  },
};

const INDEXES = {
  users: [
    { key: { email: 1 }, name: 'email_unique', unique: true },
  ],
  pdfs: [
    // GET /pdfs: one user's PDFs, newest first.
    { key: { ownerId: 1, createdAt: -1 }, name: 'owner_created' },
    { key: { status: 1, updatedAt: 1 }, name: 'status_updated' },
  ],
  jobs: [
    // One processing job per PDF; re-enqueueing reuses it.
    { key: { pdfId: 1, type: 1 }, name: 'pdf_type_unique', unique: true },
    // The worker's sweeper looks for jobs stuck in pending_enqueue.
    { key: { status: 1, updatedAt: 1 }, name: 'status_updated' },
  ],
  request_logs: [
    // TTL index: MongoDB deletes entries 7 days after `timestamp`.
    { key: { timestamp: 1 }, name: 'ttl_7d', expireAfterSeconds: 7 * 24 * 3600 },
    { key: { requestId: 1 }, name: 'request_id' },
  ],
};

module.exports = {
  async up(db) {
    const existing = new Set((await db.listCollections({}, { nameOnly: true }).toArray()).map((c) => c.name));
    for (const [name, $jsonSchema] of Object.entries(SCHEMAS)) {
      const validator = { $jsonSchema };
      if (existing.has(name)) {
        await db.command({ collMod: name, validator, validationLevel: 'strict', validationAction: 'error' });
      } else {
        await db.createCollection(name, { validator, validationLevel: 'strict', validationAction: 'error' });
      }
      await db.collection(name).createIndexes(INDEXES[name]);
    }
  },

  /** Removes validators and indexes but keeps the data (never drop users' PDFs by accident). */
  async down(db) {
    for (const name of Object.keys(SCHEMAS)) {
      await db.command({ collMod: name, validator: {}, validationLevel: 'off' });
      for (const idx of INDEXES[name]) {
        await db.collection(name).dropIndex(idx.name).catch(() => {});
      }
    }
  },

  SCHEMAS,
  INDEXES,
};
