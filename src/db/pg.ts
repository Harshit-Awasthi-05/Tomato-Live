import { Pool, type PoolClient } from 'pg';
import { getEnv } from '../config/env.js';

const env = getEnv();

// Keep max at 10 to stay within free-tier session pooler connection limits.
export const pool = new Pool({
  connectionString: env.DATABASE_URL,
  max: 10,
  connectionTimeoutMillis: 2000,
  idleTimeoutMillis: 30000,
  keepAlive: true,
});

pool.on('error', (err) => {
  // Log message only so credentials in the connection string are never exposed.
  console.error('PostgreSQL pool error:', err.message);
});

export async function runInTransaction<T>(
  targetPool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await targetPool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  return runInTransaction(pool, fn);
}

export async function checkPgHealth(
  timeoutMs = 2000,
  targetPool: Pick<Pool, 'connect'> = pool,
): Promise<void> {
  const client = await targetPool.connect();
  let released = false;
  let timer: NodeJS.Timeout | undefined;
  let onClientError: ((err: Error) => void) | undefined;

  const releaseOnce = (err?: Error) => {
    if (!released) {
      released = true;
      client.release(err);
    }
  };

  try {
    await Promise.race([
      client.query('SELECT 1'),
      new Promise<never>((_resolve, reject) => {
        // pg-pool removes its idle error listener on connect(), so guard against socket resets while checked out.
        onClientError = (err: Error) => {
          releaseOnce(err);
          reject(err);
        };
        client.on('error', onClientError);

        timer = setTimeout(() => {
          const err = new Error('PostgreSQL health check timed out');
          releaseOnce(err);
          reject(err);
        }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (onClientError !== undefined) {
      client.removeListener('error', onClientError);
    }
    releaseOnce();
  }
}

export async function closePg(): Promise<void> {
  await pool.end();
}

