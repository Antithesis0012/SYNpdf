// (e) LOAD-BALANCER DISTRIBUTION: many users browsing. The per-replica split
// comes from the gateway's own counters (run.sh prints the before/after
// difference): auth round-robin, pdf sticky by user.
//
//   ./loadtest/run.sh lb-distribution
//   KILL=1 ./loadtest/run.sh lb-distribution    kills one pdf-service replica
//                                               at 10s and restarts it at 25s:
//                                               errors should stay ~0
import http from 'k6/http';
import { check, sleep } from 'k6';
import { BASE_URL, PASSWORD, email, json, auth, registerUser, makeSummary, TREND_STATS, statusThresholds } from './lib/common.js';

const USERS = Number(__ENV.USERS || 30);

export const options = {
  summaryTrendStats: TREND_STATS,
  scenarios: { browse: { executor: 'constant-vus', vus: USERS, duration: __ENV.DURATION || '40s' } },
  thresholds: { ...statusThresholds(), http_req_failed: ['rate<0.01'] },
};

export function setup() {
  return { users: Array.from({ length: USERS }, (_, i) => ({ mail: email('lb', i), token: registerUser(email('lb', i)) })) };
}

export default function ({ users }) {
  const u = users[(__VU - 1) % users.length];
  const list = http.get(`${BASE_URL}/pdfs`, { ...auth(u.token), tags: { name: 'GET /pdfs' } });
  check(list, { 'list 200': (r) => r.status === 200 });
  if (__ITER % 10 === 0) {
    const r = http.post(`${BASE_URL}/auth/login`, JSON.stringify({ email: u.mail, password: PASSWORD }), { ...json(), tags: { name: 'POST /auth/login' } });
    check(r, { 'login 200': (x) => x.status === 200 });
  }
  sleep(0.1);
}

export const handleSummary = makeSummary('lb-distribution', () => ({ users: USERS, killedReplicaDuringRun: __ENV.KILL === '1' }));
