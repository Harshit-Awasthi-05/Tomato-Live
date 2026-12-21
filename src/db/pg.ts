import { Pool, type PoolClient } from 'pg';
import { getEnv } from '../config/env.js';

const env = getEnv();

// Keep max at 10 to stay within free-tier session pooler connection limits.
export const pool = new Pool({
  connectionString: env.DATABASE_URL,
  max: 10,
  connectionTimeoutMillis: 2000,
  idleTimeoutMillis: 30000,
});

pool.on('error', (err) => {
  // Log message only so credentials in the connection string are never exposed.
  console.error('PostgreSQL pool error:', err.message);
});

export async function withTransaction<T>(
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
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

export async function checkPgHealth(): Promise<void> {
  await pool.query('SELECT 1');
}

export async function closePg(): Promise<void> {
  await pool.end();
}

