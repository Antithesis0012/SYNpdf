
const http = require("node:http");

const GATEWAY = "http://gateway:8080/metrics/all";
const INTERVAL = 20000;

let metrics = "";


function escapeLabel(value) {
  return String(value ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/\n/g, "\\n")
    .replace(/"/g, '\\"');
}

function generate(data) {
  const samples = [];
  const definitions = new Map();

  function add(name, help, type, labels, value) {
    const number = Number(value);
    if (!Number.isFinite(number)) return;

    definitions.set(name, { help, type });

    const labelText = Object.entries(labels || {})
      .map(([key, val]) => `${key}="${escapeLabel(val)}"`)
      .join(",");

    samples.push(
      `${name}${labelText ? `{${labelText}}` : ""} ${number}`
    );
  }

  function serviceMetrics(service, instance) {
    const name = instance.service || service;
    const id = instance.instance || "unknown";

    add("synpdf_service_uptime_seconds",
      "Service uptime in seconds", "gauge",
      { service: name, instance: id }, instance.uptimeSec);

    add("synpdf_service_requests_total",
      "Total service requests", "counter",
      { service: name, instance: id }, instance.requests?.total);

    for (const [status, count] of Object.entries(
      instance.requests?.byStatus || {}
    )) {
      add("synpdf_service_requests_by_status",
        "Requests grouped by HTTP status",
        "gauge", { service: name, instance: id, status }, count);
    }

    for (const percentile of ["p50", "p95", "p99", "mean", "max"]) {
      add(`synpdf_service_latency_${percentile}_milliseconds`,
        "Service request latency in milliseconds",
        "gauge", { service: name, instance: id },
        instance.latencyMs?.[percentile]);
    }

    const cache = instance.cache;

    if (cache) {
      for (const level of ["l1", "l2"]) {
        const c = cache[level];
        if (!c) continue;

        for (const field of [
          "hits", "misses", "evictions", "expirations",
          "rejected", "sets", "l2Hits", "l2Misses", "l2Errors",
          "invalidationsReceived", "items", "bytes", "maxBytes"
        ]) {
          if (c[field] !== undefined) {
            add("synpdf_cache_operations",
              "Cache operations and statistics",
              "gauge", {
                service: name, instance: id,
                level, operation: field
              }, c[field]);
          }
        }

        if (c.hitRate !== undefined) {
          add("synpdf_cache_hit_ratio",
            "Cache hit ratio reported by the service",
            "gauge", { service: name, instance: id, level },
            c.hitRate);
        }
      }
    }

    if (instance.queue) {
      for (const field of ["length", "pending", "consumersActive"]) {
        add("synpdf_queue_jobs",
          "PDF queue statistics",
          "gauge", { instance: id, state: field },
          instance.queue[field]);
      }
    }

    if (instance.busy !== undefined) {
      add("synpdf_worker_busy",
        "Whether the worker is busy",
        "gauge", { instance: id }, instance.busy);
    }

    for (const field of [
      "processed", "failed", "retried",
      "skipped", "reclaimed", "errors"
    ]) {
      if (instance.queueStats?.[field] !== undefined) {
        add("synpdf_worker_jobs_total",
          "Worker job statistics",
          "counter", { instance: id, result: field },
          instance.queueStats[field]);
      }
    }
  }

  // Gateway metrics
  if (data.gateway) {
    serviceMetrics("gateway", data.gateway);

    const upstreams = data.gateway.upstreams || {};

    for (const [service, upstream] of Object.entries(upstreams)) {
      const breaker = upstream.breaker || {};

      const states = { CLOSED: 0, HALF_OPEN: 1, OPEN: 2 };

      add("synpdf_circuit_breaker_state",
        "Circuit breaker state: 0 closed, 1 half-open, 2 open",
        "gauge", { service },
        states[breaker.state] ?? -1);

      for (const field of [
        "recentFailures", "successes", "failures",
        "rejected", "opened", "openRemainingMs"
      ]) {
        add("synpdf_circuit_breaker_stats",
          "Circuit breaker statistics",
          "gauge", { service, statistic: field },
          breaker[field]);
      }

      for (const instance of upstream.instances || []) {
        const labels = {
          service,
          instance: instance.id || "unknown"
        };

        add("synpdf_upstream_healthy",
          "Whether an upstream instance is healthy",
          "gauge", labels, instance.healthy ? 1 : 0);

        for (const field of ["active", "requests", "failures"]) {
          add("synpdf_upstream_stats",
            "Upstream instance statistics",
            "gauge", { ...labels, statistic: field },
            instance[field]);
        }
      }
    }
  }

  // Replicated services
  for (const service of ["auth-service", "pdf-service", "worker"]) {
    for (const instance of data[service] || []) {
      serviceMetrics(service, instance);
    }
  }

  const headers = [];

  for (const [name, def] of definitions) {
    headers.push(`# HELP ${name} ${def.help}`);
    headers.push(`# TYPE ${name} ${def.type}`);
  }

  return [...headers, ...samples].join("\n") + "\n";
}

async function collect() {
  try {
    const response = await fetch(GATEWAY, {
      signal: AbortSignal.timeout(15000)
    });

    if (!response.ok) {
      throw new Error(`Gateway returned HTTP ${response.status}`);
    }

    const data = await response.json();
    metrics = generate(data);
  } catch (error) {
    console.error("Metrics collection failed:", error.message);
  }
}

const server = http.createServer((req, res) => {
  if (req.url !== "/metrics") {
    res.writeHead(404);
    return res.end("Not found");
  }

  res.writeHead(200, {
    "Content-Type": "text/plain; version=0.0.4; charset=utf-8"
  });

  res.end(metrics || "# Waiting for first metrics collection\n");
});

server.listen(9108, "0.0.0.0", () => {
  console.log("SYNpdf metrics exporter listening on port 9108");
  collect();
  setInterval(collect, INTERVAL);
});
