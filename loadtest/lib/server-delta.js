// Compare two /metrics/all snapshots (taken by run.sh right before and after a
// k6 run) and report what the SERVERS saw: requests per replica, 429s, retries,
// breaker activity, cache hit rate per layer, jobs per worker.
// Usage (run.sh does this): node server-delta.js <scenario>
'use strict';
const fs = require('fs');
const path = require('path');

const name = process.argv[2];
const dir = path.join(__dirname, '..', 'results');
const read = (f) => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
const before = read(`${name}-metrics-before.json`);
const after = read(`${name}-metrics-after.json`);

const c = (m, k) => (m && m.counters && m.counters[k]) || 0;
const byInstance = (list) => Object.fromEntries((list || []).filter((m) => m && m.instance).map((m) => [m.instance, m]));
const pct = (num, den) => (den ? `${((num / den) * 100).toFixed(1)}%` : '-');

const out = { scenario: name, gateway: {}, upstreams: {}, auth: {}, pdf: {}, worker: {} };

// Gateway
const gb = before.gateway; const ga = after.gateway;
out.gateway = {
  requests: (ga.requests.total || 0) - (gb.requests.total || 0),
  rateLimited429: c(ga, 'ratelimit_rejected') - c(gb, 'ratelimit_rejected'),
  retries: c(ga, 'upstream_retries') - c(gb, 'upstream_retries'),
  breakerFastFails: c(ga, 'breaker_rejected') - c(gb, 'breaker_rejected'),
};
for (const [svc, ua] of Object.entries(ga.upstreams || {})) {
  const ub = (gb.upstreams || {})[svc] || { instances: [], breaker: {} };
  const prev = Object.fromEntries(ub.instances.map((i) => [i.id, i.requests]));
  const perReplica = Object.fromEntries(ua.instances.map((i) => [i.id, i.requests - (prev[i.id] || 0)]));
  out.upstreams[svc] = {
    lbStrategy: ua.lbStrategy,
    requestsPerReplica: perReplica,
    breaker: { stateNow: ua.breaker.state, timesOpened: (ua.breaker.opened || 0) - (ub.breaker.opened || 0) },
  };
}

// auth-service replicas
const ab = byInstance(before['auth-service']);
for (const [id, m] of Object.entries(byInstance(after['auth-service']))) {
  out.auth[id] = { logins: c(m, 'logins_ok') - c(ab[id], 'logins_ok'), p95Ms: m.latencyMs.p95 };
}

// pdf-service replicas: cache
const pb = byInstance(before['pdf-service']);
let l1h = 0; let l1m = 0; let l2h = 0; let l2m = 0; let evictions = 0;
for (const [id, m] of Object.entries(byInstance(after['pdf-service']))) {
  const b = pb[id];
  const d = (pathFn) => pathFn(m) - (b ? pathFn(b) : 0);
  const h1 = d((x) => x.cache.l1.hits); const m1 = d((x) => x.cache.l1.misses);
  const h2 = d((x) => x.cache.l2.l2Hits); const m2 = d((x) => x.cache.l2.l2Misses);
  const ev = d((x) => x.cache.l1.evictions);
  l1h += h1; l1m += m1; l2h += h2; l2m += m2; evictions += ev;
  out.pdf[id] = { requests: d((x) => x.requests.total), l1HitRate: pct(h1, h1 + m1), l1Bytes: m.cache.l1.bytes, evictions: ev, p95Ms: m.latencyMs.p95 };
}
out.cache = { l1HitRate: pct(l1h, l1h + l1m), l2HitRate: pct(l2h, l2h + l2m), l1Hits: l1h, l1Misses: l1m, l2Hits: l2h, l2Misses: l2m, evictions };

// workers
const wb = byInstance(before.worker);
for (const [id, m] of Object.entries(byInstance(after.worker))) {
  out.worker[id] = {
    processed: c(m, 'jobs_done') - c(wb[id], 'jobs_done'),
    failed: c(m, 'jobs_failed') - c(wb[id], 'jobs_failed'),
    retried: c(m, 'jobs_retry') - c(wb[id], 'jobs_retry'),
    processingP95Ms: m.latencyMs.p95,
  };
}

fs.writeFileSync(path.join(dir, `${name}-server.json`), JSON.stringify(out, null, 2));
const line = (label, v) => console.log(`${label.padEnd(26)}${typeof v === 'object' ? JSON.stringify(v) : v}`);
console.log(`---- server-side view (${name}) ----`);
line('gateway', out.gateway);
for (const [svc, u] of Object.entries(out.upstreams)) line(`${svc} (${u.lbStrategy})`, u.requestsPerReplica), line(`  breaker`, u.breaker);
if (Object.values(out.auth).some((a) => a.logins)) line('logins per auth replica', Object.fromEntries(Object.entries(out.auth).map(([k, v]) => [k, v.logins])));
line('cache (all pdf replicas)', out.cache);
if (Object.values(out.worker).some((w) => w.processed || w.failed)) line('jobs per worker', out.worker);
console.log(`saved: loadtest/results/${name}-server.json`);
