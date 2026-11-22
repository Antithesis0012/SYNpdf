'use strict';
const { ObjectId } = require('mongodb');
const { HttpError } = require('./errors');

/**
 * Users repository. The schema validator and the unique email index come from
 * the migrations in /db (the "migrate" container runs before this service).
 * The app only depends on this small interface:
 *   findByEmail(email) -> user | null
 *   create({email, passwordHash, name}) -> user   (throws 409 on duplicate email)
 * so tests can use the in-memory version below instead of MongoDB.
 */
function mongoUserRepo(db) {
  const users = db.collection('users');
  return {
    async findByEmail(email) {
      return users.findOne({ email });
    },
    async create({ email, passwordHash, name }) {
      const doc = { _id: new ObjectId(), email, passwordHash, name, createdAt: new Date() };
      try {
        await users.insertOne(doc);
      } catch (err) {
        if (err.code === 11000) throw new HttpError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
        throw err;
      }
      return doc;
    },
  };
}

function memoryUserRepo() {
  const byEmail = new Map();
  return {
    async findByEmail(email) { return byEmail.get(email) || null; },
    async create({ email, passwordHash, name }) {
      if (byEmail.has(email)) throw new HttpError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
      const doc = { _id: new ObjectId(), email, passwordHash, name, createdAt: new Date() };
      byEmail.set(email, doc);
      return doc;
    },
  };
}

/** The user as returned to clients: never includes the password hash. */
function publicUser(u) {
  return { id: u._id.toString(), email: u.email, name: u.name, createdAt: u.createdAt };
}

module.exports = { mongoUserRepo, memoryUserRepo, publicUser };
