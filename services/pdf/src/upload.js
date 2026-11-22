'use strict';
const path = require('node:path');
const busboy = require('busboy');
const { HttpError } = require('./errors');

const PDF_MAGIC = Buffer.from('%PDF-');

/** Keep a safe display name: no directories, no control characters, at most 255 chars. */
function cleanFilename(raw) {
  // eslint-disable-next-line no-control-regex
  const base = path.basename(String(raw || '')).replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return (base || 'document.pdf').slice(0, 255);
}

/**
 * Stream a multipart upload's "file" field into GridFS.
 *
 * - Never buffers the file: chunks flow from the socket into GridFS, with
 *   backpressure (pause the request while GridFS is busy).
 * - Validates by content, not just by the client's Content-Type: the first
 *   bytes must be "%PDF-".
 * - Enforces maxBytes as the bytes arrive; a partial file is deleted (abort()).
 * - On any error it keeps reading (and discarding) the rest of the request
 *   before rejecting. Answering while the client is still sending would make
 *   the TCP connection reset, and the client would never see our error.
 *
 * @returns {Promise<{gridFsId: import('mongodb').ObjectId, size: number, originalName: string}>}
 */
function receivePdfUpload(req, { bucket, maxBytes, ownerId }) {
  return new Promise((resolve, reject) => {
    let bb;
    try {
      bb = busboy({ headers: req.headers, limits: { files: 1, fileSize: maxBytes, fields: 10, parts: 12 } });
    } catch {
      req.resume();
      reject(new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Expected multipart/form-data with a "file" field'));
      return;
    }

    let fileDone = null; // promise for the one file we accept
    let parseError = null;

    bb.on('file', (field, file, info) => {
      if (field !== 'file' || fileDone) {
        file.resume(); // not ours: discard
        return;
      }
      const originalName = cleanFilename(info.filename);
      fileDone = new Promise((fileResolve, fileReject) => {
        const upload = bucket.openUploadStream(originalName, { metadata: { ownerId }, contentType: 'application/pdf' });
        let size = 0;
        let head = Buffer.alloc(0); // first bytes, held until the magic number is checked
        let failed = null;

        const fail = (err) => {
          if (failed) return;
          failed = err;
          file.resume(); // keep draining so the request finishes cleanly
          upload.abort().catch(() => {}); // delete chunks already written
          fileReject(err);
        };

        const write = (chunk) => {
          if (!upload.write(chunk)) {
            file.pause();
            upload.once('drain', () => file.resume());
          }
        };

        file.on('data', (chunk) => {
          if (failed) return;
          size += chunk.length;
          if (head !== null) {
            head = Buffer.concat([head, chunk]);
            if (head.length < PDF_MAGIC.length) return;
            if (!head.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC)) {
              fail(new HttpError(415, 'NOT_A_PDF', 'File is not a PDF'));
              return;
            }
            const buffered = head;
            head = null;
            write(buffered);
            return;
          }
          write(chunk);
        });

        file.on('limit', () => {
          fail(new HttpError(413, 'FILE_TOO_LARGE', `PDF must be at most ${Math.round(maxBytes / 1048576)} MB`));
        });

        file.on('end', () => {
          if (failed) return;
          if (head !== null) {
            fail(new HttpError(415, 'NOT_A_PDF', 'File is not a PDF')); // fewer than 5 bytes
            return;
          }
          upload.end();
        });

        upload.on('finish', () => {
          if (!failed) fileResolve({ gridFsId: upload.id, size, originalName });
        });
        upload.on('error', (err) => fail(err));
      });
      // Avoid an unhandled rejection before 'close' awaits it.
      fileDone.catch(() => {});
    });

    bb.on('error', (err) => {
      parseError = new HttpError(400, 'MALFORMED_UPLOAD', `Malformed multipart body: ${err.message}`);
      req.unpipe(bb);
      req.resume();
      if (fileDone) fileDone.catch(() => {}).finally(() => reject(parseError));
      else reject(parseError);
    });

    bb.on('close', () => {
      if (parseError) return;
      if (!fileDone) {
        reject(new HttpError(400, 'NO_FILE', 'Missing "file" field in the upload'));
        return;
      }
      fileDone.then(resolve, reject);
    });

    req.pipe(bb);
  });
}

module.exports = { receivePdfUpload, cleanFilename };
