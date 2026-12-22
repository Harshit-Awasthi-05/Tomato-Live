import { createHash } from 'node:crypto';
import type { Redis } from 'ioredis';
import { redis as defaultRedis } from '../db/redis.js';
import { AppError, ERROR_CODES } from './errors.js';

const LOGIN_MAX_PAIR_FAILURES = 10;
const LOGIN_MAX_IP_FAILURES = 30;
const LOGIN_WINDOW_SECONDS = 15 * 60;

function hashEmail(email: string): string {
  return createHash('sha256').update(email, 'utf8').digest('hex').slice(0, 16);
}

function loginPairKey(ip: string, email: string): string {
  return `rl:login:pair:${ip}:${hashEmail(email)}`;
}

function loginIpKey(ip: string): string {
  return `rl:login:ip:${ip}`;
}

export async function checkLoginRateLimit(
  ip: string,
  email: string,
  redisClient: Redis = defaultRedis,
): Promise<void> {
  const [pairRaw, ipRaw] = await redisClient.mget(
    loginPairKey(ip, email),
    loginIpKey(ip),
  );
  const pairCount = pairRaw === null ? 0 : Number(pairRaw);
  const ipCount = ipRaw === null ? 0 : Number(ipRaw);

  if (
    (Number.isFinite(pairCount) && pairCount >= LOGIN_MAX_PAIR_FAILURES) ||
    (Number.isFinite(ipCount) && ipCount >= LOGIN_MAX_IP_FAILURES)
  ) {
    throw new AppError(
      429,
      ERROR_CODES.RATE_LIMITED,
      'Too many failed login attempts, please try again later',
    );
  }
}

const INCR_WITH_FIXED_TTL_LUA = `
for i = 1, #KEYS do
  local c = redis.call('INCR', KEYS[i])
  if c == 1 or redis.call('TTL', KEYS[i]) == -1 then
    redis.call('EXPIRE', KEYS[i], tonumber(ARGV[1]))
  end
end
return 1
`;

export async function recordLoginFailure(
  ip: string,
  email: string,
  redisClient: Redis = defaultRedis,
): Promise<void> {
  const pairKey = loginPairKey(ip, email);
  const ipKey = loginIpKey(ip);

  // Atomically increment both counters and set a fixed-window TTL on creation.
  await redisClient.eval(
    INCR_WITH_FIXED_TTL_LUA,
    2,
    pairKey,
    ipKey,
    LOGIN_WINDOW_SECONDS,
  );
}

export async function clearLoginFailures(
  ip: string,
  email: string,
  redisClient: Redis = defaultRedis,
): Promise<void> {
  await redisClient.del(loginPairKey(ip, email));
}

const SUPPORT_MAX_REQUESTS = 20;
const SUPPORT_WINDOW_SECONDS = 15 * 60;

export async function checkSupportRateLimit(
  userId: string,
  redisClient: Redis = defaultRedis,
  maxRequests: number = SUPPORT_MAX_REQUESTS,
): Promise<void> {
  const key = `rl:support:user:${userId}`;
  const countRaw = await redisClient.eval(
    `local c = redis.call('INCR', KEYS[1])
if c == 1 or redis.call('TTL', KEYS[1]) == -1 then
  redis.call('EXPIRE', KEYS[1], tonumber(ARGV[1]))
end
return c`,
    1,
    key,
    SUPPORT_WINDOW_SECONDS,
  );
  const count = Number(countRaw);
  if (Number.isFinite(count) && count > maxRequests) {
    throw new AppError(
      429,
      ERROR_CODES.RATE_LIMITED,
      'Too many support requests, please try again later',
    );
  }
}
