'use strict';

/**
 * Circuit breaker, one per downstream service, written from scratch.
 *
 *            N failures within windowMs
 *   CLOSED ──────────────────────────────► OPEN ──── every request: 503 at once
 *     ▲                                     │          (no waiting on a dead service)
 *     │ trial succeeds                      │ cooldownMs elapsed
 *     │                                     ▼
 *     └───────────────────────────────── HALF_OPEN ── lets halfOpenMaxCalls trial
 *                trial fails → OPEN again              requests through
 *
 * Why: when a service is down, every request to it would hang until the
 * proxy timeout, tying up gateway sockets and making the client wait. An
 * open breaker answers in microseconds and gives the service room to
 * recover. The half-open state probes for recovery with a few real requests
 * instead of hitting the service with full traffic at once.
 *
 * A "failure" is decided by the caller: here, a connection error, timeout,
 * no healthy replica, or a 5xx response.
 *
 * Usage:
 *   const permit = breaker.tryAcquire();
 *   if (!permit.allowed) return reply503(permit.retryAfterMs);
 *   try { ...; breaker.record(true) } catch { breaker.record(false) }
 */

const STATES = Object.freeze({ CLOSED: 'CLOSED', OPEN: 'OPEN', HALF_OPEN: 'HALF_OPEN' });

class CircuitBreaker {
  /**
   * @param {object} opts
   * @param {string} opts.name
   * @param {number} [opts.failureThreshold]  failures within the window that open the circuit
   * @param {number} [opts.windowMs]          sliding window for counting failures
   * @param {number} [opts.cooldownMs]        how long OPEN lasts before probing
   * @param {number} [opts.halfOpenMaxCalls]  concurrent trial requests in HALF_OPEN
   * @param {() => number} [opts.now]         injectable clock for tests
   * @param {(from:string, to:string, breaker:CircuitBreaker) => void} [opts.onStateChange]
   */
  constructor({
    name, failureThreshold = 5, windowMs = 10000, cooldownMs = 10000, halfOpenMaxCalls = 1,
    now = Date.now, onStateChange,
  }) {
    if (!(failureThreshold >= 1) || !(windowMs > 0) || !(cooldownMs > 0) || !(halfOpenMaxCalls >= 1)) {
      throw new Error('Invalid circuit breaker configuration');
    }
    Object.assign(this, { name, failureThreshold, windowMs, cooldownMs, halfOpenMaxCalls, now, onStateChange });
    this.state = STATES.CLOSED;
    this.failureTimes = []; // timestamps of recent failures (CLOSED only), oldest first
    this.openedAt = 0;
    this.halfOpenInFlight = 0;
    this.lastStateChangeAt = now();
    this.counters = { successes: 0, failures: 0, rejected: 0, opened: 0 };
  }

  transition(to) {
    if (this.state === to) return;
    const from = this.state;
    this.state = to;
    this.lastStateChangeAt = this.now();
    if (to === STATES.OPEN) {
      this.openedAt = this.now();
      this.counters.opened++;
    }
    if (to === STATES.CLOSED) this.failureTimes = [];
    if (to !== STATES.HALF_OPEN) this.halfOpenInFlight = 0;
    this.onStateChange?.(from, to, this);
  }

  /** Drop failures that have slid out of the window. */
  prune() {
    const cutoff = this.now() - this.windowMs;
    while (this.failureTimes.length && this.failureTimes[0] <= cutoff) this.failureTimes.shift();
  }

  /**
   * Ask permission to send a request. In HALF_OPEN this reserves one of the
   * trial slots, so every allowed request MUST be followed by record().
   * @returns {{allowed: boolean, state: string, retryAfterMs: number}}
   */
  tryAcquire() {
    if (this.state === STATES.OPEN) {
      const remaining = this.openedAt + this.cooldownMs - this.now();
      if (remaining > 0) {
        this.counters.rejected++;
        return { allowed: false, state: this.state, retryAfterMs: remaining };
      }
      this.transition(STATES.HALF_OPEN);
    }
    if (this.state === STATES.HALF_OPEN) {
      if (this.halfOpenInFlight >= this.halfOpenMaxCalls) {
        this.counters.rejected++;
        return { allowed: false, state: this.state, retryAfterMs: 1000 };
      }
      this.halfOpenInFlight++;
      return { allowed: true, state: this.state, retryAfterMs: 0 };
    }
    return { allowed: true, state: this.state, retryAfterMs: 0 };
  }

  /** Report the outcome of a request that tryAcquire() allowed. */
  record(success) {
    if (success) this.counters.successes++;
    else this.counters.failures++;

    if (this.state === STATES.HALF_OPEN) {
      this.halfOpenInFlight = Math.max(0, this.halfOpenInFlight - 1);
      // One good trial proves the service is back; one bad one sends us back to OPEN.
      this.transition(success ? STATES.CLOSED : STATES.OPEN);
      return;
    }
    if (this.state === STATES.OPEN) return; // late result of a request sent before opening

    if (!success) {
      this.failureTimes.push(this.now());
      this.prune();
      if (this.failureTimes.length >= this.failureThreshold) this.transition(STATES.OPEN);
    }
  }

  /** Current state, accounting for an elapsed cooldown (OPEN reported as HALF_OPEN-ready). */
  snapshot() {
    this.prune();
    const openRemaining = this.state === STATES.OPEN ? Math.max(0, this.openedAt + this.cooldownMs - this.now()) : 0;
    return {
      state: this.state,
      recentFailures: this.failureTimes.length,
      failureThreshold: this.failureThreshold,
      windowMs: this.windowMs,
      cooldownMs: this.cooldownMs,
      openRemainingMs: openRemaining,
      lastStateChange: new Date(this.lastStateChangeAt).toISOString(),
      ...this.counters,
    };
  }
}

module.exports = { CircuitBreaker, STATES };
