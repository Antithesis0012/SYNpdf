-- Token bucket rate limiter, executed atomically inside Redis.
--
-- Because Redis runs a Lua script start-to-finish without interleaving other
-- commands, the read-refill-take-write sequence below cannot race, even when
-- several gateway replicas share the same Redis.
--
-- KEYS[1]  bucket key, e.g. "rl:user:<id>" or "rl:ip:<addr>"
-- ARGV[1]  capacity          (max tokens = max burst)
-- ARGV[2]  refill per second (sustained rate)
-- ARGV[3]  cost              (tokens this request consumes, normally 1)
-- ARGV[4]  now in ms         (optional; tests pass a fixed clock, production
--                             leaves it empty so Redis' own clock is used and
--                             gateway replicas never disagree about time)
--
-- Returns { allowed (0|1), remaining tokens (floored), retryAfterMs }

local capacity = tonumber(ARGV[1])
local rate     = tonumber(ARGV[2])
local cost     = tonumber(ARGV[3])

local now
if ARGV[4] ~= nil and ARGV[4] ~= '' then
  now = tonumber(ARGV[4])
else
  local t = redis.call('TIME')            -- { seconds, microseconds }
  now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
end

-- Load the stored state. A missing key means a brand-new (full) bucket.
local state  = redis.call('HMGET', KEYS[1], 'tokens', 'ts')
local tokens = tonumber(state[1])
local ts     = tonumber(state[2])
if tokens == nil or ts == nil then
  tokens = capacity
  ts = now
end

-- Refill in proportion to the time since the last request, capped at capacity.
local elapsed = math.max(0, now - ts)
tokens = math.min(capacity, tokens + (elapsed * rate) / 1000)

local allowed = 0
local retryAfterMs = 0
if tokens >= cost then
  tokens = tokens - cost
  allowed = 1
else
  -- Time until enough tokens have dripped back in for this request.
  retryAfterMs = math.ceil(((cost - tokens) * 1000) / rate)
end

redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'ts', tostring(now))
-- An idle bucket refills completely after capacity/rate seconds, after which
-- the key holds no information, so let Redis drop it (plus 1s slack).
redis.call('PEXPIRE', KEYS[1], math.ceil((capacity * 1000) / rate) + 1000)

return { allowed, math.floor(tokens), retryAfterMs }
