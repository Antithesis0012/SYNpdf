// (c) UPLOAD BURST: many uploads at once. pdf-service answers 202 straight
// away; the jobs pile up in the Redis Stream and the 2 workers drain it.
// A monitor samples the queue backlog every 500 ms.
//
//   ./loadtest/run.sh upload-burst            (UPLOADS=150)
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Trend, Counter } from 'k6/metrics';
import exec from 'k6/execution';
import { BASE_URL, email, registerUser, uploadSample, waitProcessed, makeSummary, TREND_STATS, statusThresholds } from './lib/common.js';

const UPLOADS = Number(__ENV.UPLOADS || 150);
const VUS = Number(__ENV.VUS || 50);
const timeToReady = new Trend('time_to_ready_ms', true);
const backlog = new Trend('queue_backlog');
const outcome = new Counter('processing_outcome');

export const options = {
  summaryTrendStats: TREND_STATS,
  scenarios: {
    burst: { executor: 'shared-iterations', vus: VUS, iterations: UPLOADS, maxDuration: '3m', exec: 'burst' },
    monitor: { executor: 'constant-vus', vus: 1, duration: __ENV.MONITOR || '40s', exec: 'monitor' },
  },
  thresholds: {
    ...statusThresholds(),
    'http_req_duration{name:POST /pdfs}': ['p(95)<3000'],
    'processing_outcome{result:ready}': ['count>=0'], 'processing_outcome{result:failed}': ['count>=0'], 'processing_outcome{result:timeout}': ['count>=0'],
  },
};

export function setup() {
  return { tokens: Array.from({ length: 10 }, (_, i) => registerUser(email('upload', i))) };
}

export function burst({ tokens }) {
  const token = tokens[exec.scenario.iterationInTest % tokens.length];
  const r = uploadSample(token, { tags: { name: 'POST /pdfs' } });
  check(r, { 'upload 202': (x) => x.status === 202 });
  if (r.status !== 202) return;
  const done = waitProcessed(token, r.json('id'));
  outcome.add(1, { result: done.status });
  if (done.status === 'ready') timeToReady.add(done.ms);
}

export function monitor() {
  const r = http.get(`${BASE_URL}/health`, { tags: { name: 'GET /health (monitor)' } });
  if (r.status === 200 || r.status === 503) {
    const w = r.json('checks.worker');
    if (w && typeof w.backlog === 'number') backlog.add(w.backlog);
  }
  sleep(0.5);
}

export const handleSummary = makeSummary('upload-burst', (data) => {
  const v = (k) => data.metrics[k]?.values || {};
  const up = v('http_req_duration{name:POST /pdfs}');
  const ttr = v('time_to_ready_ms');
  return {
    uploads: UPLOADS,
    uploadAcceptMs: { p50: up.med, p95: up['p(95)'], max: up.max },
    timeToReadyMs: { p50: ttr.med, p95: ttr['p(95)'], max: ttr.max },
    queueBacklog: { max: v('queue_backlog').max, avg: v('queue_backlog').avg },
    outcomes: { ready: v('processing_outcome{result:ready}').count || 0, failed: v('processing_outcome{result:failed}').count || 0, timeout: v('processing_outcome{result:timeout}').count || 0 },
  };
});
