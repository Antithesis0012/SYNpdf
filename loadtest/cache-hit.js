// (b) LRU HIT RATE: the same PDFs opened over and over (the viewer makes many
// Range requests). Starts with cold caches (run.sh restarts pdf-service and
// flushes Redis), so the report shows hit rate cold → warm, per layer.
//
//   ./loadtest/run.sh cache-hit                            (sticky, default)
//   LB_STRATEGY_PDF=round-robin ./loadtest/run.sh cache-hit  (compare)
//
// Cache under pressure (working set larger than one replica's LRU):
//   PDF=large USERS=30 CACHE_MAX_BYTES=4194304 ./loadtest/run.sh cache-hit
// 30 × 300 KB = 9 MB of PDFs vs 4 MB of LRU per replica: sticky routing gives
// each replica a third of the users (fits), round-robin makes every replica
// cache everything (evictions).
import http from 'k6/http';
import { check } from 'k6';
import { Rate, Counter } from 'k6/metrics';
import { BASE_URL, email, auth, registerUser, preparePdf, makeSummary, TREND_STATS, statusThresholds } from './lib/common.js';

const USERS = Number(__ENV.USERS || 10);
const COLD_SECONDS = 5; // first seconds count as "cold"
const hit = new Rate('cache_hit');
const layer = new Counter('cache_layer');

export const options = {
  summaryTrendStats: TREND_STATS,
  scenarios: { open: { executor: 'constant-vus', vus: Number(__ENV.VUS || 20), duration: __ENV.DURATION || '30s' } },
  thresholds: {
    ...statusThresholds(),
    'cache_hit{phase:cold}': ['rate>=0'], 'cache_hit{phase:warm}': ['rate>0.8'],
    'cache_layer{layer:HIT-L1}': ['count>=0'], 'cache_layer{layer:HIT-L2}': ['count>=0'], 'cache_layer{layer:MISS}': ['count>=0'],
  },
};

export function setup() {
  const users = [];
  for (let i = 0; i < USERS; i++) {
    const token = registerUser(email('cache', i));
    users.push({ token, pdfId: preparePdf(token, __ENV.PDF || 'sample') });
  }
  return { users, start: Date.now() };
}

function record(res, phase) {
  const x = res.headers['X-Cache'] || 'none';
  hit.add(x.startsWith('HIT'), { phase });
  layer.add(1, { layer: x });
}

export default function ({ users, start }) {
  const u = users[(__VU - 1) % users.length];
  const phase = (Date.now() - start) / 1000 < COLD_SECONDS ? 'cold' : 'warm';
  // A viewer: metadata, then a few byte ranges of the file.
  const meta = http.get(`${BASE_URL}/pdfs/${u.pdfId}`, { ...auth(u.token), tags: { name: 'GET /pdfs/:id' } });
  record(meta, phase);
  for (const range of ['bytes=0-1023', 'bytes=1024-', 'bytes=-512']) {
    const r = http.get(`${BASE_URL}/pdfs/${u.pdfId}/file`, { ...auth(u.token, { range }), tags: { name: 'GET /pdfs/:id/file' } });
    record(r, phase);
    check(r, { 'range 206': (x) => x.status === 206 });
  }
}

export const handleSummary = makeSummary('cache-hit', (data) => {
  const v = (k) => data.metrics[k]?.values || {};
  const pct = (x) => (x === undefined ? '-' : `${(x * 100).toFixed(1)}%`);
  return {
    lbStrategyPdf: __ENV.LB_STRATEGY_PDF || 'sticky',
    pdf: __ENV.PDF || 'sample', users: USERS, cacheMaxBytesPerReplica: __ENV.CACHE_MAX_BYTES || '104857600 (default)',
    hitRate: { cold: pct(v('cache_hit{phase:cold}').rate), warm: pct(v('cache_hit{phase:warm}').rate), overall: pct(v('cache_hit').rate) },
    byLayer: { 'HIT-L1': v('cache_layer{layer:HIT-L1}').count || 0, 'HIT-L2': v('cache_layer{layer:HIT-L2}').count || 0, MISS: v('cache_layer{layer:MISS}').count || 0 },
  };
});
