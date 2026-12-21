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

export async function recordLoginFailure(
  ip: string,
  email: string,
  redisClient: Redis = defaultRedis,
): Promise<void> {
  const pairKey = loginPairKey(ip, email);
  const ipKey = loginIpKey(ip);

  const pairCount = await redisClient.incr(pairKey);
  if (pairCount === 1) {
    await redisClient.expire(pairKey, LOGIN_WINDOW_SECONDS);
  }

  const ipCount = await redisClient.incr(ipKey);
  if (ipCount === 1) {
    await redisClient.expire(ipKey, LOGIN_WINDOW_SECONDS);
  }
}

export async function clearLoginFailures(
  ip: string,
  email: string,
  redisClient: Redis = defaultRedis,
): Promise<void> {
  await redisClient.del(loginPairKey(ip, email));
}
