// (d) RATE-LIMIT FLOOD: one user sends 100 req/s against a bucket of
// 20 tokens refilled at 10/s. Expect ~10 req/s to pass and the rest to get 429
// with Retry-After. A second, well-behaved user at 2 req/s must be unaffected.
// Runs with the DEFAULT limits (run.sh does not raise them for this one).
//
//   ./loadtest/run.sh rate-limit-flood
import http from 'k6/http';
import { check } from 'k6';
import { Rate, Counter } from 'k6/metrics';
import { BASE_URL, email, auth, registerUser, makeSummary, TREND_STATS, statusThresholds } from './lib/common.js';

const RATE = Number(__ENV.RATE || 100);
const retryAfter = new Rate('has_retry_after');
const result = new Counter('result');

// 429 is the expected answer here, not a failure.
http.setResponseCallback(http.expectedStatuses(200, 429));

export const options = {
  summaryTrendStats: TREND_STATS,
  scenarios: {
    flood: { executor: 'constant-arrival-rate', rate: RATE, timeUnit: '1s', duration: __ENV.DURATION || '20s', preAllocatedVUs: 50, maxVUs: 200, exec: 'flood' },
    neighbour: { executor: 'constant-arrival-rate', rate: 2, timeUnit: '1s', duration: __ENV.DURATION || '20s', preAllocatedVUs: 2, exec: 'neighbour' },
  },
  thresholds: {
    ...statusThresholds(),
    'result{who:flooder,status:200}': ['count>=0'], 'result{who:flooder,status:429}': ['count>0'],
    'result{who:neighbour,status:200}': ['count>0'], 'result{who:neighbour,status:429}': ['count==0'],
    has_retry_after: ['rate==1'],
  },
};

export function setup() {
  return { flooder: registerUser(email('flooder', 0)), neighbour: registerUser(email('neighbour', 0)) };
}

export function flood({ flooder }) {
  const r = http.get(`${BASE_URL}/pdfs`, { ...auth(flooder), tags: { name: 'GET /pdfs (flooder)' } });
  result.add(1, { who: 'flooder', status: String(r.status) });
  if (r.status === 429) {
    retryAfter.add(!!r.headers['Retry-After']);
    check(r, { '429 has X-RateLimit-Remaining: 0': (x) => x.headers['X-Ratelimit-Remaining'] === '0' });
  }
}

export function neighbour({ neighbour: token }) {
  const r = http.get(`${BASE_URL}/pdfs`, { ...auth(token), tags: { name: 'GET /pdfs (neighbour)' } });
  result.add(1, { who: 'neighbour', status: String(r.status) });
}

export const handleSummary = makeSummary('rate-limit-flood', (data) => {
  const c = (k) => data.metrics[k]?.values.count || 0;
  const secs = (data.state?.testRunDurationMs || 1) / 1000;
  const ok = c('result{who:flooder,status:200}');
  return {
    flooder: { sentRps: RATE, allowed: ok, rejected429: c('result{who:flooder,status:429}'), allowedRps: Number((ok / secs).toFixed(2)) },
    neighbour: { allowed: c('result{who:neighbour,status:200}'), rejected429: c('result{who:neighbour,status:429}') },
    retryAfterOnEvery429: `${((data.metrics.has_retry_after?.values.rate || 0) * 100).toFixed(1)}%`,
  };
});
