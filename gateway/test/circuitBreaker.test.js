'use strict';
const { test, describe } = require('node:test');
const assert = require('node:assert/strict');
const { CircuitBreaker, STATES } = require('../src/resilience/circuitBreaker');

function make(opts = {}) {
  const clock = { t: 1_000_000 };
  const changes = [];
  const b = new CircuitBreaker({
    name: 'svc', failureThreshold: 3, windowMs: 1000, cooldownMs: 5000, halfOpenMaxCalls: 1,
    now: () => clock.t, onStateChange: (from, to) => changes.push(`${from}->${to}`), ...opts,
  });
  return { b, clock, changes };
}
const fail = (b) => { assert.equal(b.tryAcquire().allowed, true); b.record(false); };
const succeed = (b) => { assert.equal(b.tryAcquire().allowed, true); b.record(true); };

describe('CircuitBreaker', () => {
  test('starts CLOSED and lets requests through', () => {
    const { b } = make();
    assert.equal(b.state, STATES.CLOSED);
    succeed(b); succeed(b);
    assert.equal(b.state, STATES.CLOSED);
  });

  test('opens after N failures within the window', () => {
    const { b, changes } = make();
    fail(b); fail(b);
    assert.equal(b.state, STATES.CLOSED);
    fail(b);
    assert.equal(b.state, STATES.OPEN);
    assert.deepEqual(changes, ['CLOSED->OPEN']);
  });

  test('failures that slide out of the window are forgotten', () => {
    const { b, clock } = make();
    fail(b); fail(b);
    clock.t += 1001; // both are now older than the 1 s window
    fail(b);
    assert.equal(b.state, STATES.CLOSED);
    assert.equal(b.snapshot().recentFailures, 1);
  });

  test('successes do not reset failures inside the window (count-in-window, not consecutive)', () => {
    const { b } = make();
    fail(b); succeed(b); fail(b); succeed(b); fail(b);
    assert.equal(b.state, STATES.OPEN);
  });

  test('OPEN rejects immediately with the remaining cooldown as retryAfter', () => {
    const { b, clock } = make();
    fail(b); fail(b); fail(b);
    clock.t += 2000;
    const p = b.tryAcquire();
    assert.equal(p.allowed, false);
    assert.equal(p.retryAfterMs, 3000);
    assert.equal(b.snapshot().rejected, 1);
  });

  test('after the cooldown it goes HALF_OPEN and allows only one trial at a time', () => {
    const { b, clock } = make();
    fail(b); fail(b); fail(b);
    clock.t += 5000;
    const trial = b.tryAcquire();
    assert.equal(trial.allowed, true);
    assert.equal(b.state, STATES.HALF_OPEN);
    const second = b.tryAcquire(); // trial still in flight
    assert.equal(second.allowed, false);
  });

  test('a successful trial closes the circuit', () => {
    const { b, clock, changes } = make();
    fail(b); fail(b); fail(b);
    clock.t += 5000;
    succeed(b);
    assert.equal(b.state, STATES.CLOSED);
    assert.deepEqual(changes, ['CLOSED->OPEN', 'OPEN->HALF_OPEN', 'HALF_OPEN->CLOSED']);
    assert.equal(b.snapshot().recentFailures, 0); // fresh start
  });

  test('a failed trial re-opens the circuit for another full cooldown', () => {
    const { b, clock } = make();
    fail(b); fail(b); fail(b);
    clock.t += 5000;
    fail(b);
    assert.equal(b.state, STATES.OPEN);
    clock.t += 4999;
    assert.equal(b.tryAcquire().allowed, false);
    clock.t += 1;
    assert.equal(b.tryAcquire().allowed, true);
    assert.equal(b.snapshot().opened, 2);
  });

  test('halfOpenMaxCalls > 1 allows several concurrent trials', () => {
    const { b, clock } = make({ halfOpenMaxCalls: 2 });
    fail(b); fail(b); fail(b);
    clock.t += 5000;
    assert.equal(b.tryAcquire().allowed, true);
    assert.equal(b.tryAcquire().allowed, true);
    assert.equal(b.tryAcquire().allowed, false);
  });

  test('late results from before the circuit opened are ignored', () => {
    const { b } = make();
    const inFlight = b.tryAcquire(); // sent while CLOSED
    assert.equal(inFlight.allowed, true);
    fail(b); fail(b); fail(b);
    b.record(true); // the earlier request finishes successfully, after opening
    assert.equal(b.state, STATES.OPEN);
  });

  test('snapshot reports state and counters', () => {
    const { b } = make();
    succeed(b); fail(b);
    const s = b.snapshot();
    assert.equal(s.state, 'CLOSED');
    assert.equal(s.successes, 1);
    assert.equal(s.failures, 1);
    assert.equal(s.failureThreshold, 3);
  });

  test('rejects an invalid configuration', () => {
    assert.throws(() => new CircuitBreaker({ name: 'x', failureThreshold: 0 }));
    assert.throws(() => new CircuitBreaker({ name: 'x', cooldownMs: 0 }));
  });
});
