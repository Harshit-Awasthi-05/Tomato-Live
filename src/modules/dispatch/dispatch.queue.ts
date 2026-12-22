import { Queue, Worker, type Job } from 'bullmq';
import { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { getEnv } from '../../config/env.js';
import { pool as defaultPool } from '../../db/pg.js';
import { redis as defaultRedis } from '../../db/redis.js';
import {
  dispatchOrder,
  expireOffer,
  runSweeper,
  type DispatchDeps,
} from './dispatch.service.js';

export interface DispatchJobData {
  orderId?: string;
  offerId?: string;
}

export interface DispatchSystemOptions {
  queueName?: string;
  redisUrl?: string;
  pool?: Pool;
  redis?: Redis;
  nowMs?: () => number;
  sweeperIntervalMs?: number;
  concurrency?: number;
}

export interface DispatchSystem {
  queue: Queue<DispatchJobData>;
  worker: Worker<DispatchJobData>;
  enqueueDispatch: (orderId: string) => Promise<void>;
  enqueueExpire: (offerId: string, delayMs?: number) => Promise<void>;
  ensureSweeperScheduled: () => Promise<void>;
  close: () => Promise<void>;
}

const DEFAULT_SWEEPER_INTERVAL_MS = 3000;
const DEFAULT_EXPIRE_DELAY_MS = 30_000;
const DEFAULT_CONCURRENCY = 10;

export async function startDispatchSystem(
  options: DispatchSystemOptions = {},
): Promise<DispatchSystem> {
  const redisUrl = options.redisUrl ?? getEnv().REDIS_URL;
  const queueName = options.queueName ?? 'dispatch';
  const sweeperIntervalMs =
    options.sweeperIntervalMs ?? DEFAULT_SWEEPER_INTERVAL_MS;
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;

  // BullMQ requires maxRetriesPerRequest: null; keep 2 dedicated connections (Queue + Worker).
  const queueConnection = new Redis(redisUrl, {
    maxRetriesPerRequest: null,
    connectTimeout: 2000,
  });
  const workerConnection = new Redis(redisUrl, {
    maxRetriesPerRequest: null,
    connectTimeout: 2000,
  });

  queueConnection.on('error', (err) => {
    console.error('BullMQ queue Redis error:', err.message);
  });
  workerConnection.on('error', (err) => {
    console.error('BullMQ worker Redis error:', err.message);
  });

  const queue = new Queue<DispatchJobData>(queueName, {
    connection: queueConnection,
  });
  queue.on('error', (err) => {
    console.error('BullMQ queue error:', err.message);
  });

  const enqueueDispatch = async (orderId: string): Promise<void> => {
    // BullMQ v5 forbids ':' in custom jobId, so use '-' separator.
    await queue.add(
      'dispatch',
      { orderId },
      {
        jobId: `dispatch-${orderId}`,
        removeOnComplete: true,
        removeOnFail: true,
        attempts: 3,
        backoff: { type: 'exponential', delay: 500 },
      },
    );
  };

  const enqueueExpire = async (
    offerId: string,
    delayMs: number = DEFAULT_EXPIRE_DELAY_MS,
  ): Promise<void> => {
    await queue.add(
      'expire',
      { offerId },
      {
        jobId: `expire-${offerId}`,
        delay: delayMs,
        removeOnComplete: true,
        removeOnFail: true,
        attempts: 3,
        backoff: { type: 'exponential', delay: 500 },
      },
    );
  };

  const serviceDeps: DispatchDeps = {
    pool: options.pool ?? defaultPool,
    redis: options.redis ?? defaultRedis,
    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    enqueueDispatch,
    enqueueExpire,
    sweeperState: { stuckCursor: null },
  };

  const worker = new Worker<DispatchJobData>(
    queueName,
    async (job: Job<DispatchJobData>) => {
      if (job.name === 'dispatch' && job.data.orderId) {
        await dispatchOrder(job.data.orderId, serviceDeps);
      } else if (job.name === 'expire' && job.data.offerId) {
        await expireOffer(job.data.offerId, serviceDeps);
      } else if (job.name === 'sweep') {
        await runSweeper(serviceDeps);
      }
    },
    {
      connection: workerConnection,
      concurrency,
    },
  );
  worker.on('error', (err) => {
    console.error('BullMQ worker error:', err.message);
  });
  worker.on('failed', (job, err) => {
    const data = job?.data as
      | { orderId?: string; offerId?: string }
      | undefined;
    console.error(
      JSON.stringify({
        event: 'dispatch_job_failed',
        job_name: job?.name ?? 'unknown',
        ...(data?.orderId ? { order_id: data.orderId } : {}),
        ...(data?.offerId ? { offer_id: data.offerId } : {}),
        error: err.message,
      }),
    );
  });

  let closed = false;
  const ensureSweeperScheduled = async (): Promise<void> => {
    if (closed) {
      return;
    }
    await queue.upsertJobScheduler(
      'dispatch-sweeper',
      { every: sweeperIntervalMs },
      {
        name: 'sweep',
        opts: {
          removeOnComplete: true,
          removeOnFail: true,
        },
      },
    );
  };

  queueConnection.on('ready', () => {
    void ensureSweeperScheduled().catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      console.error('Failed to restore dispatch sweeper schedule:', msg);
    });
  });

  await ensureSweeperScheduled();

  return {
    queue,
    worker,
    enqueueDispatch,
    enqueueExpire,
    ensureSweeperScheduled,
    close: async () => {
      closed = true;
      await worker.close();
      await queue.close();
      await Promise.allSettled([
        queueConnection.quit(),
        workerConnection.quit(),
      ]);
    },
  };
}
