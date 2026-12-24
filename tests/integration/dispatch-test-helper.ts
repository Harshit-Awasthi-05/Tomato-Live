import http from 'node:http';
import { Redis } from 'ioredis';
import { Pool } from 'pg';
import { expect } from 'vitest';
import { createApp } from '../../src/app.js';
import { signAccessToken } from '../../src/common/auth.js';
import { getEnv } from '../../src/config/env.js';
import { runMigrations } from '../../src/db/migrate.js';
import {
  RIDERS_GEO_KEY,
  RIDERS_LASTSEEN_KEY,
} from '../../src/modules/riders/riders.repo.js';

export const TEST_DB_NAME = 'tomato_live_test';

export const CUST_ID = '10000000-0000-4000-8000-000000000001';
export const RIDER_1 = '30000000-0000-4000-8000-000000000001';
export const RIDER_2 = '30000000-0000-4000-8000-000000000002';
export const ADMIN_ID = '40000000-0000-4000-8000-000000000001';

export interface DispatchTestEnv {
  testPool: Pool;
  testRedis: Redis;
  baseUrl: string;
  closeServer: () => Promise<void>;
  custToken: string;
  rider1Token: string;
  rider2Token: string;
  adminToken: string;
}

export interface RestaurantSeed {
  id: string;
  name: string;
  lat: number;
  lng: number;
}

export function buildDbUrl(baseUrl: string, dbName: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  return url.toString();
}

export async function setupDispatchTestEnv(): Promise<DispatchTestEnv> {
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

  const testPool = new Pool({
    connectionString: buildDbUrl(env.DATABASE_URL, TEST_DB_NAME),
    max: 15,
    connectionTimeoutMillis: 2000,
  });
  const testRedis = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: 1,
    connectTimeout: 2000,
    commandTimeout: 2000,
  });

  const app = createApp({
    orders: { pool: testPool },
    riders: { redis: testRedis },
    dispatch: { pool: testPool, redis: testRedis },
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (addr === null || typeof addr !== 'object') {
    throw new Error('Expected address');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  const closeServer = () =>
    new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close((err) => (err ? reject(err) : resolve()));
    });

  return {
    testPool,
    testRedis,
    baseUrl,
    closeServer,
    custToken: signAccessToken({ id: CUST_ID, role: 'customer' }),
    rider1Token: signAccessToken({ id: RIDER_1, role: 'rider' }),
    rider2Token: signAccessToken({ id: RIDER_2, role: 'rider' }),
    adminToken: signAccessToken({ id: ADMIN_ID, role: 'admin' }),
  };
}

export async function teardownDispatchTestEnv(
  env: DispatchTestEnv,
): Promise<void> {
  await env.closeServer();
  await env.testPool.end();
  await env.testRedis.quit();
}

export async function resetDispatchTestState(
  env: DispatchTestEnv,
  restaurants: RestaurantSeed[],
): Promise<void> {
  await env.testPool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(env.testPool);
  await seedDispatchActors(env.testPool, restaurants);
  await env.testRedis.del(RIDERS_GEO_KEY, RIDERS_LASTSEEN_KEY);
}

export async function seedDispatchActors(
  testPool: Pool,
  restaurants: RestaurantSeed[],
): Promise<void> {
  await testPool.query(
    `INSERT INTO users (id, role, name) VALUES
      ($1, 'customer', 'Cust 1'),
      ($2, 'rider', 'Rider 1'),
      ($3, 'rider', 'Rider 2'),
      ($4, 'admin', 'Admin')`,
    [CUST_ID, RIDER_1, RIDER_2, ADMIN_ID],
  );
  for (const r of restaurants) {
    await testPool.query(
      `INSERT INTO users (id, role, name) VALUES ($1, 'restaurant', $2)`,
      [r.id, r.name],
    );
  }
  await testPool.query(
    'INSERT INTO customers (user_id, lat, lng) VALUES ($1, 12.97, 77.59)',
    [CUST_ID],
  );
  for (const r of restaurants) {
    await testPool.query(
      'INSERT INTO restaurants (user_id, lat, lng) VALUES ($1, $2, $3)',
      [r.id, r.lat, r.lng],
    );
  }
  await testPool.query(
    `INSERT INTO riders (user_id, capacity, active_load) VALUES
      ($1, 2, 0),
      ($2, 2, 0)`,
    [RIDER_1, RIDER_2],
  );
}

export async function assertDispatchInvariants(testPool: Pool): Promise<void> {
  const overCap = await testPool.query<{ c: number }>(
    'SELECT count(*)::int AS c FROM riders WHERE active_load > capacity OR active_load < 0',
  );
  expect(overCap.rows[0]?.c).toBe(0);

  const loadMismatch = await testPool.query<{ c: number }>(
    `SELECT count(*)::int AS c FROM riders r
     WHERE r.active_load <> (
       SELECT count(*) FROM orders o
       WHERE o.rider_id = r.user_id AND o.status IN ('READY', 'PICKED_UP')
     )`,
  );
  expect(loadMismatch.rows[0]?.c).toBe(0);

  const doubleAccepted = await testPool.query<{ c: number }>(
    `SELECT count(*)::int AS c FROM (
       SELECT order_id FROM offers
       WHERE status = 'ACCEPTED'
       GROUP BY order_id
       HAVING count(*) > 1
     ) t`,
  );
  expect(doubleAccepted.rows[0]?.c).toBe(0);
}

export async function createReadyOrder(
  baseUrl: string,
  testPool: Pool,
  custToken: string,
  key: string,
  restaurantId: string,
  itemName = 'Biryani',
  price = 250,
): Promise<string> {
  const res = await fetch(`${baseUrl}/api/orders`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${custToken}`,
      'idempotency-key': key,
    },
    body: JSON.stringify({
      restaurant_id: restaurantId,
      items: [{ name: itemName, qty: 1, price }],
    }),
  });
  expect(res.status).toBe(201);
  const order = (await res.json()) as { id: string };
  await testPool.query(
    `UPDATE orders SET status = 'READY', payment_status = 'PAID' WHERE id = $1`,
    [order.id],
  );
  return order.id;
}

export async function pingRider(
  baseUrl: string,
  riderId: string,
  token: string,
  lat: number,
  lng: number,
): Promise<void> {
  const res = await fetch(`${baseUrl}/api/riders/${riderId}/location`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ lat, lng }),
  });
  expect(res.status).toBe(204);
}
