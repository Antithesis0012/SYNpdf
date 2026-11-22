// Shared helpers for the k6 scripts. Runs inside the grafana/k6 container
// (see run.sh), where the repository is mounted at /work.
import http from 'k6/http';
import { check, sleep } from 'k6';

export const BASE_URL = __ENV.BASE_URL || 'http://localhost:8080';
export const PASSWORD = 'loadtest-password-123';

// open() must run in the init context, so the fixture is loaded at import time.
const PDFS = {
  sample: open('../../scripts/fixtures/sample.pdf', 'b'), // 1.2 KB, 3 pages
  large: open('../../scripts/fixtures/large.pdf', 'b'), // ~300 KB, 3 pages
};

/** Unique-per-run email so scripts can be re-run against the same database. */
export function email(prefix, i) {
  return `${prefix}-${__ENV.RUN_ID || Date.now()}-${i}@loadtest.example`;
}

export function json(token) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  return { headers };
}

export function auth(token, extra = {}) {
  return { headers: { authorization: `Bearer ${token}`, ...extra } };
}

/** Register a user (or log in if it already exists); returns the JWT. */
export function registerUser(mail) {
  let r = http.post(`${BASE_URL}/auth/register`, JSON.stringify({ email: mail, password: PASSWORD, name: 'Load Test' }), json());
  if (r.status === 409) r = http.post(`${BASE_URL}/auth/login`, JSON.stringify({ email: mail, password: PASSWORD }), json());
  if (r.status !== 200 && r.status !== 201) throw new Error(`register ${mail} failed: ${r.status} ${r.body}`);
  return r.json('token');
}

export function uploadSample(token, params = {}, which = 'sample') {
  return http.post(`${BASE_URL}/pdfs`, { file: http.file(PDFS[which], `${which}.pdf`, 'application/pdf') }, { ...auth(token), ...params });
}

/** Poll until the PDF leaves "processing"; returns { status, ms } */
export function waitProcessed(token, id, timeoutSec = 120) {
  const start = Date.now();
  while ((Date.now() - start) / 1000 < timeoutSec) {
    const r = http.get(`${BASE_URL}/pdfs/${id}`, { ...auth(token), tags: { name: 'GET /pdfs/:id (poll)' } });
    const status = r.status === 200 ? r.json('status') : null;
    if (status && status !== 'processing') return { status, ms: Date.now() - start };
    sleep(0.25);
  }
  return { status: 'timeout', ms: Date.now() - start };
}

/** Upload the sample for a user and wait until a worker has processed it; returns the PDF id. */
export function preparePdf(token, which = 'sample') {
  const r = uploadSample(token, {}, which);
  check(r, { 'setup upload 202': (x) => x.status === 202 });
  const id = r.json('id');
  const done = waitProcessed(token, id);
  if (done.status !== 'ready') throw new Error(`sample PDF not processed: ${done.status}`);
  return id;
}

export function scrapeMetrics() {
  const r = http.get(`${BASE_URL}/metrics/all`, { tags: { name: 'GET /metrics/all' } });
  return r.status === 200 ? r.json() : null;
}

// Report

export const TREND_STATS = ['avg', 'min', 'med', 'max', 'p(90)', 'p(95)', 'p(99)', 'count'];

const STATUSES = [200, 201, 202, 204, 206, 304, 400, 401, 404, 409, 413, 415, 416, 429, 500, 502, 503, 504];

/**
 * k6 only reports per-tag breakdowns (e.g. http_reqs{status:429}) for
 * sub-metrics referenced in thresholds, so declare one always-true threshold
 * per status code we want counted. Merge into options.thresholds.
 */
export function statusThresholds() {
  return Object.fromEntries(STATUSES.map((s) => [`http_reqs{status:${s}}`, ['count>=0']]));
}

function fmt(n, digits = 1) {
  return n === undefined || n === null || Number.isNaN(n) ? '-' : Number(n).toFixed(digits);
}

/** Collect "name{tag:value}" sub-metrics of a counter into { value: count }. */
export function tagged(data, metric, tag) {
  const out = {};
  for (const [key, m] of Object.entries(data.metrics)) {
    const match = key.match(new RegExp(`^${metric}\\{${tag}:(.*)\\}$`));
    if (match) out[match[1]] = m.values.count;
  }
  return out;
}

/**
 * Write results/<name>-summary.json (full k6 data plus our condensed report)
 * and print the condensed report.
 */
export function makeSummary(name, extra = () => ({})) {
  return (data) => {
    const m = (k) => data.metrics[k]?.values || {};
    const dur = m('http_req_duration');
    const report = {
      scenario: name,
      finishedAt: new Date().toISOString(),
      durationSec: Math.round((data.state?.testRunDurationMs || 0) / 1000),
      requests: m('http_reqs').count || 0,
      throughputRps: Number(fmt(m('http_reqs').rate, 2)),
      failedRate: Number(fmt((m('http_req_failed').rate || 0) * 100, 2)),
      latencyMs: {
        avg: Number(fmt(dur.avg)), p50: Number(fmt(dur.med)), p90: Number(fmt(dur['p(90)'])),
        p95: Number(fmt(dur['p(95)'])), p99: Number(fmt(dur['p(99)'])), max: Number(fmt(dur.max)),
      },
      statusCodes: Object.fromEntries(Object.entries(tagged(data, 'http_reqs', 'status')).filter(([, n]) => n > 0)),
      ...extra(data, m),
    };
    const lines = [
      '',
      `==== ${name} ====`,
      `requests:     ${report.requests} in ${report.durationSec}s  (${report.throughputRps} req/s)`,
      `latency (ms): p50 ${report.latencyMs.p50}  p95 ${report.latencyMs.p95}  p99 ${report.latencyMs.p99}  max ${report.latencyMs.max}`,
      `status codes: ${JSON.stringify(report.statusCodes)}`,
      `http failed:  ${report.failedRate}%  (k6 counts 4xx/5xx as failed unless expected)`,
    ];
    for (const [k, v] of Object.entries(report)) {
      if (!['scenario', 'finishedAt', 'durationSec', 'requests', 'throughputRps', 'failedRate', 'latencyMs', 'statusCodes'].includes(k)) {
        lines.push(`${(k + ':').padEnd(14)}${typeof v === 'object' ? JSON.stringify(v) : v}`);
      }
    }
    lines.push(`saved:        loadtest/results/${name}-summary.json`, '');
    return {
      stdout: lines.join('\n'),
      [`/work/loadtest/results/${name}-summary.json`]: JSON.stringify({ report, k6: data }, null, 2),
    };
  };
}
