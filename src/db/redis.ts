import { Redis } from 'ioredis';
import { getEnv } from '../config/env.js';

const env = getEnv();

// Fail fast on dead Redis so /health can return 503 promptly instead of hanging on 20 retries.
export const redis = new Redis(env.REDIS_URL, {
  lazyConnect: true,
  maxRetriesPerRequest: 1,
  connectTimeout: 2000,
  commandTimeout: 2000,
});

redis.on('error', (err) => {
  // Log message only so credentials in the Redis URL are never exposed.
  console.error('Redis error:', err.message);
});

export async function checkRedisHealth(): Promise<void> {
  await redis.ping();
}

export async function closeRedis(): Promise<void> {
  if (redis.status !== 'end') {
    await redis.quit();
  }
}

