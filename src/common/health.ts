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

interface HealthResult {
  healthy: boolean;
  checks: {
    postgres: 'ok' | 'error';
    redis: 'ok' | 'error';
  };
}

export function createHealthRouter(deps: HealthDeps = {}): Router {
  const router = Router();
  const checkPg = deps.checkPg ?? checkPgHealth;
  const checkRedis = deps.checkRedis ?? checkRedisHealth;
  const timeoutMs = deps.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
  let inFlightProbe: Promise<HealthResult> | null = null;

  router.get('/', async (_req, res) => {
    if (inFlightProbe === null) {
      inFlightProbe = Promise.all([
        runCheckWithTimeout('postgres', checkPg, timeoutMs),
        runCheckWithTimeout('redis', checkRedis, timeoutMs),
      ])
        .then(([postgres, redis]) => ({
          healthy: postgres === 'ok' && redis === 'ok',
          checks: { postgres, redis },
        }))
        .finally(() => {
          inFlightProbe = null;
        });
    }

    const result = await inFlightProbe;
    res.status(result.healthy ? 200 : 503).json({
      status: result.healthy ? 'ok' : 'error',
      checks: result.checks,
    });
  });

  return router;
}
