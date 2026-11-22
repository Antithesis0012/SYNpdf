'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const { createPdfTools } = require('../src/pdfTools');

// Real poppler-utils. Present in the worker image; skipped locally if not installed.
const hasPoppler = (() => { try { execFileSync('pdfinfo', ['-v'], { stdio: 'ignore' }); return true; } catch { return false; } })();
const fixtures = path.join(__dirname, '../../scripts/fixtures');
const tools = createPdfTools({ timeoutMs: 10000, thumbnailSize: 200, textPreviewChars: 40 });

test('reads page count, renders a PNG thumbnail, extracts text', { skip: !hasPoppler && 'poppler-utils not installed' }, async () => {
  const tmp = path.join(os.tmpdir(), `synpdf-test-${process.pid}.pdf`);
  fs.copyFileSync(path.join(fixtures, 'sample.pdf'), tmp);
  try {
    assert.equal(await tools.pageCount(tmp), 3);
    const png = await tools.thumbnail(tmp);
    assert.ok(png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'PNG signature');
    assert.equal(fs.existsSync(`${tmp}-thumb.png`), false, 'temporary PNG removed');
    const text = await tools.textPreview(tmp);
    assert.ok(text.startsWith('SYNpdf sample Page 1 of 3'));
    assert.ok(text.length <= 40);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
});

test('a corrupt PDF raises a permanent error', { skip: !hasPoppler && 'poppler-utils not installed' }, async () => {
  await assert.rejects(tools.pageCount(path.join(fixtures, 'corrupt.pdf')), (err) => err.permanent === true && /Could not read PDF/.test(err.message));
});

test('a missing tool is a transient error (worth retrying)', async () => {
  const { PdfToolError } = require('../src/pdfTools');
  const orig = process.env.PATH;
  process.env.PATH = '/nonexistent';
  try {
    await assert.rejects(tools.pageCount('/x.pdf'), (err) => err instanceof PdfToolError && err.permanent === false);
  } finally {
    process.env.PATH = orig;
  }
});
