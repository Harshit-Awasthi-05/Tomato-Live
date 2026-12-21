import { Router } from 'express';
import { checkPgHealth } from '../db/pg.js';
import { checkRedisHealth } from '../db/redis.js';

const DEFAULT_CHECK_TIMEOUT_MS = 2000;

export interface HealthDeps {
  checkPg?: () => Promise<void>;
  checkRedis?: () => Promise<void>;
  timeoutMs?: number;
}

async function runCheckWithTimeout(
  name: 'postgres' | 'redis',
  fn: () => Promise<void>,
  timeoutMs: number,
): Promise<'ok' | 'error'> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      fn(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${name} health check timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }),
    ]);
    return 'ok';
  } catch (err) {
    // Log message only so connection strings/credentials are never exposed; stay silent on 200.
    const message = err instanceof Error ? err.message : 'Unknown error';
    console.error(`Health check failed (${name}):`, message);
    return 'error';
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

export function createHealthRouter(deps: HealthDeps = {}): Router {
  const router = Router();
  const checkPg = deps.checkPg ?? checkPgHealth;
  const checkRedis = deps.checkRedis ?? checkRedisHealth;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;

  router.get('/', async (_req, res) => {
    const [postgres, redis] = await Promise.all([
      runCheckWithTimeout('postgres', checkPg, timeoutMs),
      runCheckWithTimeout('redis', checkRedis, timeoutMs),
    ]);

    const healthy = postgres === 'ok' && redis === 'ok';
    res.status(healthy ? 200 : 503).json({
      status: healthy ? 'ok' : 'error',
      checks: { postgres, redis },
    });
  });

  return router;
}
