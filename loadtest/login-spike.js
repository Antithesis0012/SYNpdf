// (a) LOGIN SPIKE: a sudden jump in logins. bcrypt makes every login
// CPU-bound (~50-100 ms), so this shows how the 3 auth-service replicas
// share the load (round-robin) and where latency starts to climb.
//
//   ./loadtest/run.sh login-spike          (spike to 60 logins/s, near capacity)
//   PEAK=150 ./loadtest/run.sh login-spike (overload: ~2x capacity, latency climbs)
//
// Measured capacity on an 8-core laptop: ~68 logins/s (3 replicas, native bcrypt cost 10).
import http from 'k6/http';
import { check } from 'k6';
import { Rate } from 'k6/metrics';
import { BASE_URL, PASSWORD, email, json, registerUser, makeSummary, TREND_STATS, statusThresholds } from './lib/common.js';

const USERS = Number(__ENV.USERS || 20);
const PEAK = Number(__ENV.PEAK || 60);
const loginOk = new Rate('login_success');

export const options = {
  summaryTrendStats: TREND_STATS,
  scenarios: {
    spike: {
      executor: 'ramping-arrival-rate',
      startRate: 5, timeUnit: '1s', preAllocatedVUs: 50, maxVUs: 400,
      stages: [
        { target: 5, duration: '10s' },     // baseline
        { target: PEAK, duration: '5s' },   // spike
        { target: PEAK, duration: '20s' },  // hold
        { target: 5, duration: '5s' },      // drop
        { target: 5, duration: '10s' },     // recovery
      ],
    },
  },
  thresholds: { ...statusThresholds(), login_success: ['rate>0.95'], 'http_req_duration{name:POST /auth/login}': ['p(95)<2000'] },
};

export function setup() {
  return { emails: Array.from({ length: USERS }, (_, i) => { const e = email('spike', i); registerUser(e); return e; }) };
}

export default function ({ emails }) {
  const mail = emails[Math.floor(Math.random() * emails.length)];
  const r = http.post(`${BASE_URL}/auth/login`, JSON.stringify({ email: mail, password: PASSWORD }), { ...json(), tags: { name: 'POST /auth/login' } });
  loginOk.add(r.status === 200);
  check(r, { 'login 200': (x) => x.status === 200, 'has token': (x) => x.status === 200 && !!x.json('token') });
}

export const handleSummary = makeSummary('login-spike', (data, m) => {
  const login = data.metrics['http_req_duration{name:POST /auth/login}']?.values || {};
  return {
    peakRps: PEAK,
    loginSuccess: `${(m('login_success').rate * 100).toFixed(2)}%`,
    loginLatencyMs: { p50: login.med, p95: login['p(95)'], p99: login['p(99)'], max: login.max },
  };
});
