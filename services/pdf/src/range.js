'use strict';

/**
 * Parse an HTTP Range header (RFC 9110 §14) for a resource of `size` bytes.
 *
 * Supported forms:  bytes=0-499   bytes=500-   bytes=-500 (last 500 bytes)
 *
 * @returns
 *   { type: 'none' }                   no Range header: send the whole file (200)
 *   { type: 'range', start, end }      send bytes start..end inclusive (206)
 *   { type: 'unsatisfiable' }          range starts past the end (416)
 *   { type: 'ignore' }                 malformed or multi-range: RFC allows
 *                                      ignoring it and sending the whole file
 */
function parseRange(header, size) {
  if (header === undefined || header === null || header === '') return { type: 'none' };

  const match = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!match) return { type: 'ignore' }; // includes multi-range "bytes=0-1,5-6"
  const [, startStr, endStr] = match;
  if (startStr === '' && endStr === '') return { type: 'ignore' };

  if (startStr === '') {
    // Suffix range: the last N bytes.
    const suffix = Number(endStr);
    if (suffix === 0) return { type: 'unsatisfiable' };
    return { type: 'range', start: Math.max(0, size - suffix), end: size - 1 };
  }

  const start = Number(startStr);
  if (start >= size) return { type: 'unsatisfiable' };
  const end = endStr === '' ? size - 1 : Math.min(Number(endStr), size - 1);
  if (end < start) return { type: 'ignore' };
  return { type: 'range', start, end };
}

module.exports = { parseRange };
