'use strict';

/**
 * Redis Streams consumer for the `pdf-jobs` stream.
 *
 *   pdf-service ──XADD──► stream "pdf-jobs" ──XREADGROUP──► worker-1
 *                                    │      (group "pdf-workers") ► worker-2
 *                                    │
 *   each message is delivered to ONE consumer in the group and stays in that
 *   consumer's Pending Entries List (PEL) until it is XACKed.
 *
 * Reliability mechanisms:
 *   1. ACK after processing: a worker that crashes mid-job leaves the message
 *      in its PEL instead of losing it.
 *   2. XAUTOCLAIM: every worker periodically takes over messages that have
 *      sat unacknowledged for longer than claimIdleMs (their worker died).
 *   3. Delayed retries: a transiently failed job goes into a sorted set
 *      scored by "due time". A Lua script atomically moves due entries back
 *      onto the stream. This way a waiting retry never blocks a worker,
 *      unlike sleeping in-process.
 *   4. Sweeper: re-sends jobs that pdf-service saved in MongoDB but could
 *      not XADD (queue Redis was down). Only one worker sweeps at a time
 *      (SET NX lock).
 *
 * Processed messages are XACKed and XDELed, so XLEN equals the backlog.
 */

// Move every due retry from the delayed set to the stream, atomically, so a
// crash can never lose a retry or enqueue it twice.
const MOVE_DUE_LUA = `
local due = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', ARGV[1], 'LIMIT', 0, tonumber(ARGV[2]))
for _, member in ipairs(due) do
  redis.call('ZREM', KEYS[1], member)
  local job = cjson.decode(member)
  redis.call('XADD', KEYS[2], 'MAXLEN', '~', ARGV[3], '*',
    'type', job.type, 'pdfId', job.pdfId, 'ownerId', job.ownerId,
    'requestId', job.requestId, 'enqueuedAt', ARGV[1], 'retryOf', job.retryOf)
end
return #due
`;

/** ioredis returns stream fields as a flat [k1, v1, k2, v2] array. */
function fieldsToObject(fields) {
  const o = {};
  for (let i = 0; i < fields.length; i += 2) o[fields[i]] = fields[i + 1];
  return o;
}

class StreamConsumer {
  /**
   * @param {object} opts
   * @param {import('ioredis').Redis} opts.blocking  dedicated connection for XREADGROUP BLOCK
   * @param {import('ioredis').Redis} opts.redis     everything else
   * @param {{stream:string, group:string, consumer:string, maxLen:number, blockMs:number, claimIdleMs:number, claimEveryMs:number}} opts.queue
   * @param {(msg:object) => Promise<{action:string, delayMs?:number, reason?:string}>} opts.handle
   * @param {() => Promise<void>} [opts.sweep]   periodic sweeper body (run under a lock)
   * @param {import('pino').Logger} opts.logger
   */
  constructor({ blocking, redis, queue, handle, sweep, logger }) {
    this.blocking = blocking;
    this.redis = redis;
    this.q = queue;
    this.handle = handle;
    this.sweep = sweep;
    this.logger = logger;
    this.delayedKey = `${queue.stream}:delayed`;
    this.lockKey = `${queue.stream}:sweeper-lock`;
    this.stopping = false;
    this.timers = [];
    this.lastLoopAt = Date.now();
    this.busy = 0; // jobs in progress (main loop + reclaim can overlap)
    this.stats = { processed: 0, failed: 0, retried: 0, skipped: 0, reclaimed: 0, errors: 0 };
    redis.defineCommand('moveDueJobs', { numberOfKeys: 2, lua: MOVE_DUE_LUA });
  }

  async ensureGroup() {
    try {
      await this.redis.xgroup('CREATE', this.q.stream, this.q.group, '0', 'MKSTREAM');
    } catch (err) {
      if (!String(err.message).includes('BUSYGROUP')) throw err;
    }
  }

  /** Main loop: block for new messages, process one at a time. */
  async run() {
    await this.ensureGroup();
    this.startBackground();
    this.logger.info({ event: 'worker.ready', consumer: this.q.consumer, stream: this.q.stream, group: this.q.group }, 'worker consuming');

    while (!this.stopping) {
      this.lastLoopAt = Date.now();
      try {
        const res = await this.blocking.xreadgroup(
          'GROUP', this.q.group, this.q.consumer, 'COUNT', 1, 'BLOCK', this.q.blockMs, 'STREAMS', this.q.stream, '>',
        );
        if (!res) continue; // BLOCK timed out: nothing to do
        for (const [, entries] of res) {
          for (const [id, fields] of entries) await this.processEntry(id, fields);
        }
      } catch (err) {
        if (this.stopping) break;
        this.stats.errors++;
        if (String(err.message).includes('NOGROUP')) {
          await this.ensureGroup().catch(() => {});
        } else {
          this.logger.error({ event: 'worker.loop_error', err: err.message }, 'queue read failed, backing off');
          await new Promise((r) => setTimeout(r, 1000));
        }
      }
    }
  }

  /** Run the handler and settle the message according to its outcome. */
  async processEntry(id, fields) {
    const msg = { ...fieldsToObject(fields), streamId: id };
    this.busy++;
    try {
      const outcome = await this.handle(msg);
      if (outcome.action === 'retry') {
        const due = Date.now() + outcome.delayMs;
        const member = JSON.stringify({
          type: msg.type || 'process-pdf', pdfId: msg.pdfId, ownerId: msg.ownerId,
          requestId: msg.requestId || '', retryOf: id,
        });
        // ACK + schedule in one transaction: the job is never both pending and delayed.
        await this.redis.multi()
          .zadd(this.delayedKey, due, member)
          .xack(this.q.stream, this.q.group, id)
          .xdel(this.q.stream, id)
          .exec();
        this.stats.retried++;
      } else {
        await this.redis.multi().xack(this.q.stream, this.q.group, id).xdel(this.q.stream, id).exec();
        if (outcome.action === 'done') this.stats.processed++;
        else if (outcome.action === 'failed') this.stats.failed++;
        else {
          this.stats.skipped++;
          this.logger.info({ event: 'worker.skip', pdfId: msg.pdfId, requestId: msg.requestId, reason: outcome.reason }, 'job skipped');
        }
      }
    } catch (err) {
      // Unexpected (e.g. MongoDB down): leave it unacknowledged. XAUTOCLAIM
      // hands it to a worker again after claimIdleMs.
      this.stats.errors++;
      this.logger.error({ event: 'worker.error', pdfId: msg.pdfId, requestId: msg.requestId, err: err.message }, 'job errored, left pending for reclaim');
    } finally {
      this.busy--;
    }
  }

  /** Take over messages a dead consumer never acknowledged. */
  async reclaim() {
    let cursor = '0-0';
    do {
      const [next, entries] = await this.redis.xautoclaim(
        this.q.stream, this.q.group, this.q.consumer, this.q.claimIdleMs, cursor, 'COUNT', 10,
      );
      cursor = next;
      for (const [id, fields] of entries) {
        if (!fields) continue; // entry was deleted meanwhile
        this.stats.reclaimed++;
        this.logger.warn({ event: 'queue.reclaim', streamId: id, pdfId: fieldsToObject(fields).pdfId }, 'reclaimed stuck job');
        await this.processEntry(id, fields);
      }
    } while (cursor !== '0-0' && !this.stopping);
  }

  async moveDue() {
    return this.redis.moveDueJobs(this.delayedKey, this.q.stream, Date.now(), 50, this.q.maxLen);
  }

  /** Remove consumers of containers that no longer exist (idle > 1 h, nothing pending). */
  async pruneDeadConsumers() {
    const raw = await this.redis.xinfo('CONSUMERS', this.q.stream, this.q.group);
    for (const c of raw.map(fieldsToObject)) {
      if (c.name !== this.q.consumer && Number(c.pending) === 0 && Number(c.idle) > 3600_000) {
        await this.redis.xgroup('DELCONSUMER', this.q.stream, this.q.group, c.name);
        this.logger.info({ event: 'queue.prune_consumer', consumer: c.name }, 'removed dead consumer');
      }
    }
  }

  /** Sweeper + housekeeping, by one worker at a time. */
  async housekeeping() {
    const got = await this.redis.set(this.lockKey, this.q.consumer, 'PX', 25000, 'NX');
    if (got !== 'OK') return;
    await this.sweep?.();
    await this.pruneDeadConsumers();
  }

  startBackground() {
    const every = (ms, name, fn) => {
      const t = setInterval(() => {
        fn().catch((err) => this.logger.warn({ event: `worker.${name}_error`, err: err.message }, `${name} failed`));
      }, ms);
      t.unref();
      this.timers.push(t);
    };
    every(500, 'retry_mover', () => this.moveDue());
    every(this.q.claimEveryMs, 'reclaim', () => this.reclaim());
    every(30000, 'housekeeping', () => this.housekeeping());
  }

  /** Stop taking new work; the current job (if any) finishes first. */
  async stop() {
    this.stopping = true;
    for (const t of this.timers) clearInterval(t);
    // Wake the blocked XREADGROUP now instead of waiting up to blockMs. Safe:
    // processing never uses the blocking connection.
    this.blocking.disconnect();
    const deadline = Date.now() + 8000;
    while (this.busy > 0 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
  }
}

module.exports = { StreamConsumer, fieldsToObject, MOVE_DUE_LUA };
