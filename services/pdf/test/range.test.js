'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseRange } = require('../src/range');

test('no header means the whole file', () => {
  assert.deepEqual(parseRange(undefined, 100), { type: 'none' });
  assert.deepEqual(parseRange('', 100), { type: 'none' });
});

test('explicit, open-ended and suffix ranges', () => {
  assert.deepEqual(parseRange('bytes=0-9', 100), { type: 'range', start: 0, end: 9 });
  assert.deepEqual(parseRange('bytes=90-', 100), { type: 'range', start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=-10', 100), { type: 'range', start: 90, end: 99 });
  assert.deepEqual(parseRange('bytes=-500', 100), { type: 'range', start: 0, end: 99 });
});

test('end beyond the file is clamped', () => {
  assert.deepEqual(parseRange('bytes=50-1000', 100), { type: 'range', start: 50, end: 99 });
});

test('a start past the end is unsatisfiable (416)', () => {
  assert.deepEqual(parseRange('bytes=100-', 100), { type: 'unsatisfiable' });
  assert.deepEqual(parseRange('bytes=-0', 100), { type: 'unsatisfiable' });
});

test('malformed and multi-range headers are ignored (full 200 response)', () => {
  for (const h of ['bytes=5-2', 'bytes=-', 'items=0-5', 'bytes=0-1,4-5', 'bytes=abc']) {
    assert.deepEqual(parseRange(h, 100), { type: 'ignore' }, h);
  }
});
