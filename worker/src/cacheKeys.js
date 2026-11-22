'use strict';
// MUST match services/pdf/src/cache/keys.js. The worker invalidates the
// list and metadata that pdf-service cached while the PDF was "processing".
const listKey = (userId) => `pdf:${userId}:list`;
const metaKey = (userId, pdfId) => `pdf:${userId}:${pdfId}:meta`;
const thumbKey = (userId, pdfId) => `pdf:${userId}:${pdfId}:thumb`;

module.exports = { listKey, metaKey, thumbKey };
