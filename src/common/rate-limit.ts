import type { Redis } from 'ioredis';
import { redis as defaultRedis } from '../db/redis.js';
import { AppError, ERROR_CODES } from './errors.js';

const LOGIN_MAX_FAILURES = 10;
const LOGIN_WINDOW_SECONDS = 15 * 60;

function loginRateKey(ip: string, email: string): string {
  return `rl:login:${ip}:${email}`;
}

export async function checkLoginRateLimit(
  ip: string,
  email: string,
  redisClient: Redis = defaultRedis,
): Promise<void> {
  const raw = await redisClient.get(loginRateKey(ip, email));
  const count = raw === null ? 0 : Number(raw);
  if (Number.isFinite(count) && count >= LOGIN_MAX_FAILURES) {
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
  const key = loginRateKey(ip, email);
  const count = await redisClient.incr(key);
  if (count === 1) {
    await redisClient.expire(key, LOGIN_WINDOW_SECONDS);
  }
}

export async function clearLoginFailures(
  ip: string,
  email: string,
  redisClient: Redis = defaultRedis,
): Promise<void> {
  await redisClient.del(loginRateKey(ip, email));
}
