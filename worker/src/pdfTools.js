'use strict';
const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');

/**
 * Thin wrappers around poppler-utils (installed in the worker image):
 *   pdfinfo    page count
 *   pdftoppm   render page 1 to PNG
 *   pdftotext  plain text of the first pages
 *
 * Errors are classified:
 *   permanent  the tool ran and rejected the file (corrupt, encrypted):
 *              retrying cannot help, so the PDF fails immediately
 *   transient  timeout / tool could not run: worth retrying
 */
class PdfToolError extends Error {
  constructor(message, { permanent }) {
    super(message);
    this.permanent = permanent;
  }
}

function run(cmd, args, { timeoutMs }) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, encoding: 'buffer' }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const detail = stderr.toString().split('\n').find((l) => l.trim()) || err.message;
      if (err.killed || err.signal) {
        return reject(new PdfToolError(`${cmd} timed out after ${timeoutMs}ms`, { permanent: false }));
      }
      if (err.code === 'ENOENT') {
        return reject(new PdfToolError(`${cmd} is not installed`, { permanent: false }));
      }
      const message = /password/i.test(detail) ? 'PDF is password-protected' : `Could not read PDF: ${detail.trim()}`;
      return reject(new PdfToolError(message, { permanent: true }));
    });
  });
}

function createPdfTools({ timeoutMs, thumbnailSize, textPreviewChars }) {
  return {
    async pageCount(file) {
      const out = (await run('pdfinfo', [file], { timeoutMs })).toString();
      const m = /^Pages:\s+(\d+)/m.exec(out);
      if (!m) throw new PdfToolError('Could not read page count', { permanent: true });
      return Number(m[1]);
    },

    /** PNG of page 1, scaled so its longer side is `thumbnailSize` px. */
    async thumbnail(file) {
      const outBase = `${file}-thumb`;
      await run('pdftoppm', ['-png', '-f', '1', '-l', '1', '-scale-to', String(thumbnailSize), '-singlefile', file, outBase], { timeoutMs });
      try {
        return await fs.readFile(`${outBase}.png`);
      } finally {
        await fs.rm(`${outBase}.png`, { force: true });
      }
    },

    /** First few pages as text, whitespace collapsed, at most `textPreviewChars`; null if the PDF has no text layer. */
    async textPreview(file) {
      const out = (await run('pdftotext', ['-f', '1', '-l', '3', '-enc', 'UTF-8', '-q', file, '-'], { timeoutMs })).toString('utf8');
      const text = out.replace(/\s+/g, ' ').trim().slice(0, textPreviewChars);
      return text || null;
    },
  };
}

module.exports = { createPdfTools, PdfToolError, tmpPathFor: (dir, pdfId) => path.join(dir, `synpdf-${pdfId}-${process.pid}.pdf`) };
