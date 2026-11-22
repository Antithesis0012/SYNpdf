// (f) CIRCUIT-BREAKER DEMO: steady traffic while pdf-service is stopped and
// started again (run.sh does it automatically at 15s and 35s).
//   closed → 200s, normal latency
//   pdf-service stopped → 503s; after 5 failures the breaker OPENS and
//     answers 503 in ~1 ms without touching the service
//   pdf-service started → after the cooldown a HALF_OPEN trial succeeds →
//     CLOSED → 200s again
//
//   ./loadtest/run.sh breaker-demo
import http from 'k6/http';
import { sleep } from 'k6';
import { Counter } from 'k6/metrics';
import { BASE_URL, email, auth, registerUser, makeSummary, TREND_STATS, statusThresholds } from './lib/common.js';

const states = new Counter('breaker_state_samples');
const timeline = [];

export const options = {
  summaryTrendStats: TREND_STATS,
  scenarios: {
    traffic: { executor: 'constant-arrival-rate', rate: 20, timeUnit: '1s', duration: __ENV.DURATION || '60s', preAllocatedVUs: 20, maxVUs: 100, exec: 'traffic' },
    monitor: { executor: 'constant-vus', vus: 1, duration: __ENV.DURATION || '60s', exec: 'monitor' },
  },
  thresholds: {
    ...statusThresholds(),
    'http_req_duration{name:GET /pdfs,status:200}': ['p(95)>=0'],
    'http_req_duration{name:GET /pdfs,status:503}': ['p(95)>=0'],
    'breaker_state_samples{state:CLOSED}': ['count>=0'], 'breaker_state_samples{state:OPEN}': ['count>=0'], 'breaker_state_samples{state:HALF_OPEN}': ['count>=0'],
  },
};

export function setup() {
  return { tokens: Array.from({ length: 10 }, (_, i) => registerUser(email('breaker', i))) };
}

export function traffic({ tokens }) {
  http.get(`${BASE_URL}/pdfs`, { ...auth(tokens[Math.floor(Math.random() * tokens.length)]), tags: { name: 'GET /pdfs' } });
}

export function monitor() {
  const r = http.get(`${BASE_URL}/health`, { tags: { name: 'GET /health (monitor)' } });
  if (r.status === 200 || r.status === 503) {
    const state = r.json('circuitBreakers.pdf-service.state');
    if (state) {
      states.add(1, { state });
      if (timeline[timeline.length - 1]?.state !== state) {
        timeline.push({ state, at: new Date().toISOString().slice(11, 19) });
        console.log(`breaker pdf-service → ${state}`);
      }
    }
  }
  sleep(1);
}

export const handleSummary = makeSummary('breaker-demo', (data) => {
  const v = (k) => data.metrics[k]?.values || {};
  const ok = v('http_req_duration{name:GET /pdfs,status:200}');
  const fail = v('http_req_duration{name:GET /pdfs,status:503}');
  return {
    latencyByOutcomeMs: { '200': { p50: ok.med, p95: ok['p(95)'] }, '503': { p50: fail.med, p95: fail['p(95)'] } },
    breakerStateSamples: {
      CLOSED: v('breaker_state_samples{state:CLOSED}').count || 0,
      OPEN: v('breaker_state_samples{state:OPEN}').count || 0,
      HALF_OPEN: v('breaker_state_samples{state:HALF_OPEN}').count || 0,
    },
  };
});
