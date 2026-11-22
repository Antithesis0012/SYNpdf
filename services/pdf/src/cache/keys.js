'use strict';

/**
 * Cache keys. Every key starts with the owner's user id, so even a bug that
 * looked up the wrong PDF id could never return another user's data, because
 * the key would simply not exist for this user.
 *
 * The worker builds the same keys to invalidate entries when processing ends
 * (worker/src/cacheKeys.js must stay in sync).
 */
const listKey = (userId) => `pdf:${userId}:list`;
const metaKey = (userId, pdfId) => `pdf:${userId}:${pdfId}:meta`;
const fileKey = (userId, pdfId) => `pdf:${userId}:${pdfId}:file`;
const thumbKey = (userId, pdfId) => `pdf:${userId}:${pdfId}:thumb`;

/** Everything cached about one PDF, plus the owner's list that contains it. */
const allKeysFor = (userId, pdfId) => [listKey(userId), metaKey(userId, pdfId), fileKey(userId, pdfId), thumbKey(userId, pdfId)];

module.exports = { listKey, metaKey, fileKey, thumbKey, allKeysFor };
