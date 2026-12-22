import { Pool } from 'pg';
import { Redis } from 'ioredis';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { getEnv } from '../../src/config/env.js';
import { runMigrations } from '../../src/db/migrate.js';
import {
  acceptOffer,
  dispatchOrder,
  expireOffer,
  runSweeper,
  type SweeperState,
} from '../../src/modules/dispatch/dispatch.service.js';

const TEST_DB_NAME = 'tomato_live_test';

function buildDbUrl(baseUrl: string, dbName: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  return url.toString();
}

const env = getEnv();
const testPool = new Pool({
  connectionString: buildDbUrl(env.DATABASE_URL, TEST_DB_NAME),
});
const testRedis = new Redis(env.REDIS_URL);

const CUST_1 = '10000000-0000-4000-8000-000000000001';
const REST_1 = '20000000-0000-4000-8000-000000000001';
const RIDER_1 = '30000000-0000-4000-8000-000000000001';

beforeAll(async () => {
  await runMigrations(testPool);
});

afterAll(async () => {
  await testRedis.quit();
  await testPool.end();
});

beforeEach(async () => {
  await testPool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(testPool);
  await testRedis.flushdb();

  await testPool.query(
    `INSERT INTO users (id, email, password_hash, role, name) VALUES
       ($1, 'cust-mon@example.com', 'hash', 'customer', 'Cust'),
       ($2, 'rest-mon@example.com', 'hash', 'restaurant', 'Rest'),
       ($3, 'rider-mon@example.com', 'hash', 'rider', 'Rider')`,
    [CUST_1, REST_1, RIDER_1],
  );
  await testPool.query(
    `INSERT INTO customers (user_id, lat, lng) VALUES ($1, 12.9716, 77.5946)`,
    [CUST_1],
  );
  await testPool.query(
    `INSERT INTO restaurants (user_id, lat, lng) VALUES ($1, 12.9716, 77.5946)`,
    [REST_1],
  );
  await testPool.query(
    `INSERT INTO riders (user_id, capacity, active_load) VALUES ($1, 2, 0)`,
    [RIDER_1],
  );
});

describe('dispatch monitoring logs and 2m READY warning (integration)', () => {
  it('logs offer created, accepted, rejected, and expired only when row changed', async () => {
    await testRedis.geoadd('riders:geo', 77.5946, 12.9716, RIDER_1);
    await testRedis.zadd('riders:lastseen', Date.now(), RIDER_1);

    const orderId = '40000000-0000-4000-8000-000000000001';
    await testPool.query(
      `INSERT INTO orders (
         id, customer_id, restaurant_id, status, payment_status,
         total, items, drop_lat, drop_lng, idempotency_key, request_hash, ready_at
       ) VALUES ($1, $2, $3, 'READY', 'PAID', 100, '[]'::jsonb, 12.98, 77.6, 'k1', 'h1', now())`,
      [orderId, CUST_1, REST_1],
    );

    const infoLogs: string[] = [];
    const warnLogs: string[] = [];
    const infoSpy = vi
      .spyOn(console, 'info')
      .mockImplementation((...args: unknown[]) => infoLogs.push(args.join(' ')));
    const warnSpy = vi
      .spyOn(console, 'warn')
      .mockImplementation((...args: unknown[]) => warnLogs.push(args.join(' ')));

    try {
      const offer = await dispatchOrder(orderId, {
        pool: testPool,
        redis: testRedis,
      });
      expect(offer).not.toBeNull();
      expect(
        infoLogs.some((l) => l.includes('dispatch_offer_created')),
      ).toBe(true);

      await acceptOffer(RIDER_1, offer!.id, {
        pool: testPool,
        redis: testRedis,
      });
      expect(
        infoLogs.some((l) => l.includes('dispatch_offer_accepted')),
      ).toBe(true);

      // Force an expired offer on a second order and verify expireOffer logs once
      const order2 = '40000000-0000-4000-8000-000000000002';
      await testPool.query(
        `INSERT INTO orders (
           id, customer_id, restaurant_id, status, payment_status,
           total, items, drop_lat, drop_lng, idempotency_key, request_hash, ready_at
         ) VALUES ($1, $2, $3, 'READY', 'PAID', 100, '[]'::jsonb, 12.98, 77.6, 'k2', 'h2', now())`,
        [order2, CUST_1, REST_1],
      );
      const offer2Id = '50000000-0000-4000-8000-000000000002';
      await testPool.query(
        `INSERT INTO offers (id, order_id, rider_id, status, expires_at)
         VALUES ($1, $2, $3, 'PENDING', clock_timestamp() - interval '5 seconds')`,
        [offer2Id, order2, RIDER_1],
      );

      await expireOffer(offer2Id, { pool: testPool, redis: testRedis });
      await expireOffer(offer2Id, { pool: testPool, redis: testRedis });
      const expiredLogs = infoLogs.filter((l) =>
        l.includes('dispatch_offer_expired'),
      );
      expect(expiredLogs).toHaveLength(1);

      await expect(
        acceptOffer(RIDER_1, offer2Id, { pool: testPool, redis: testRedis }),
      ).rejects.toThrow();
      expect(
        warnLogs.some((l) => l.includes('dispatch_offer_rejected')),
      ).toBe(true);
    } finally {
      infoSpy.mockRestore();
      warnSpy.mockRestore();
    }
  });

  it('warns once per order when READY without rider > 2m (even with pending offer) and prunes after leaving state', async () => {
    const orderId = '40000000-0000-4000-8000-000000000003';
    await testPool.query(
      `INSERT INTO orders (
         id, customer_id, restaurant_id, status, payment_status,
         total, items, drop_lat, drop_lng, idempotency_key, request_hash, ready_at
       ) VALUES ($1, $2, $3, 'READY', 'PAID', 100, '[]'::jsonb, 12.98, 77.6, 'k3', 'h3', clock_timestamp() - interval '3 minutes')`,
      [orderId, CUST_1, REST_1],
    );
    // Attach a non-overdue PENDING offer to prove the 2m warning ignores pending offers
    await testPool.query(
      `INSERT INTO offers (id, order_id, rider_id, status, expires_at)
       VALUES ('50000000-0000-4000-8000-000000000003', $1, $2, 'PENDING', clock_timestamp() + interval '25 seconds')`,
      [orderId, RIDER_1],
    );

    const sweeperState: SweeperState = {
      stuckCursor: null,
      warnedReadyOrderIds: new Set<string>(),
    };
    const warnLogs: string[] = [];
    const warnSpy = vi
      .spyOn(console, 'warn')
      .mockImplementation((...args: unknown[]) => warnLogs.push(args.join(' ')));

    try {
      await runSweeper({ pool: testPool, redis: testRedis, sweeperState });
      await runSweeper({ pool: testPool, redis: testRedis, sweeperState });
      expect(
        warnLogs.filter((l) => l.includes('dispatch_ready_unassigned_2m')),
      ).toHaveLength(1);
      expect(sweeperState.warnedReadyOrderIds?.has(orderId)).toBe(true);

      // Order leaves READY -> pruned from warned set
      await testPool.query(
        `UPDATE orders SET status = 'PICKED_UP', rider_id = $2 WHERE id = $1`,
        [orderId, RIDER_1],
      );
      await runSweeper({ pool: testPool, redis: testRedis, sweeperState });
      expect(sweeperState.warnedReadyOrderIds?.has(orderId)).toBe(false);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
