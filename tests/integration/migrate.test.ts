import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { getEnv } from '../../src/config/env.js';
import { runMigrations } from '../../src/db/migrate.js';

const TEST_DB_NAME = 'tomato_live_test';

function buildDbUrl(baseUrl: string, dbName: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  return url.toString();
}

let testPool: Pool;

beforeAll(async () => {
  const env = getEnv();
  const adminPool = new Pool({
    connectionString: buildDbUrl(env.DATABASE_URL, 'postgres'),
    max: 2,
    connectionTimeoutMillis: 2000,
  });

  try {
    const exists = await adminPool.query(
      'SELECT 1 FROM pg_database WHERE datname = $1',
      [TEST_DB_NAME],
    );
    if (exists.rowCount === 0) {
      await adminPool.query(`CREATE DATABASE ${TEST_DB_NAME}`);
    }
  } finally {
    await adminPool.end();
  }

  const testDbUrl = buildDbUrl(env.DATABASE_URL, TEST_DB_NAME);
  if (!testDbUrl.endsWith(`/${TEST_DB_NAME}`)) {
    throw new Error('Refusing to run integration tests against non-test DB');
  }

  testPool = new Pool({
    connectionString: testDbUrl,
    max: 5,
    connectionTimeoutMillis: 2000,
  });
});

beforeEach(async () => {
  await testPool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
});

afterAll(async () => {
  if (testPool) {
    await testPool.end();
  }
});

describe('runMigrations (integration)', () => {
  it('applies all migrations on first run and skips them on second run', async () => {
    const first = await runMigrations(testPool);
    expect(first.applied).toEqual([
      '001_users_and_actors.sql',
      '002_orders_and_offers.sql',
      '003_webhook_events.sql',
    ]);
    expect(first.skipped).toEqual([]);

    const second = await runMigrations(testPool);
    expect(second.applied).toEqual([]);
    expect(second.skipped).toEqual([
      '001_users_and_actors.sql',
      '002_orders_and_offers.sql',
      '003_webhook_events.sql',
    ]);

    const tables = await testPool.query<{ tablename: string }>(
      `SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
    );
    expect(tables.rows.map((r) => r.tablename)).toEqual([
      'customers',
      'offers',
      'orders',
      'restaurants',
      'riders',
      'schema_migrations',
      'users',
      'webhook_events',
    ]);
  });

  it('fails loudly if recorded checksum does not match migration file', async () => {
    await runMigrations(testPool);
    await testPool.query(
      `UPDATE schema_migrations SET checksum = 'tampered' WHERE filename = '001_users_and_actors.sql'`,
    );

    await expect(runMigrations(testPool)).rejects.toThrow(/checksum mismatch/);
  });
});
