import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';
import { findStuckReadyOrders } from '../../src/modules/dispatch/dispatch.repo.js';
import {
  dispatchOrder,
  expireOffer,
  runSweeper,
  type SweeperState,
} from '../../src/modules/dispatch/dispatch.service.js';
import {
  assertDispatchInvariants as assertInvariants,
  createReadyOrder as createReadyOrderHelper,
  CUST_ID,
  type DispatchTestEnv,
  pingRider as pingRiderHelper,
  resetDispatchTestState,
  RIDER_1,
  RIDER_2,
  setupDispatchTestEnv,
  teardownDispatchTestEnv,
} from './dispatch-test-helper.js';

const REST_1 = '20000000-0000-4000-8000-000000000001';
const REST_2 = '20000000-0000-4000-8000-000000000002';
const RESTAURANTS = [
  { id: REST_1, name: 'Rest 1', lat: 12.9716, lng: 77.5946 },
  { id: REST_2, name: 'Rest 2 (far)', lat: 13.5, lng: 78.5 },
];

let dispatchEnv: DispatchTestEnv;
let testPool: Pool;
let testRedis: Redis;
let baseUrl = '';
let custToken = '';
let rider1Token = '';
let rider2Token = '';
let adminToken = '';

const assertDispatchInvariants = () => assertInvariants(testPool);
const createReadyOrder = (key: string, restaurantId = REST_1) =>
  createReadyOrderHelper(
    baseUrl,
    testPool,
    custToken,
    key,
    restaurantId,
    'Idli',
    100,
  );
const pingRider = (riderId: string, token: string, lat: number, lng: number) =>
  pingRiderHelper(baseUrl, riderId, token, lat, lng);

beforeAll(async () => {
  dispatchEnv = await setupDispatchTestEnv();
  ({ testPool, testRedis, baseUrl, custToken, rider1Token, rider2Token, adminToken } =
    dispatchEnv);
});

beforeEach(async () => {
  await resetDispatchTestState(dispatchEnv, RESTAURANTS);
});

afterAll(async () => {
  await teardownDispatchTestEnv(dispatchEnv);
});

describe('missing dispatch race tests (integration, 20x each)', () => {
  it('cancel racing accept leaves consistent state and zero leaked capacity (20 iterations)', async () => {
    await pingRider(RIDER_1, rider1Token, 12.9717, 77.5947);

    for (let i = 0; i < 20; i++) {
      await testPool.query('DELETE FROM offers; DELETE FROM orders;');
      await testPool.query(
        'UPDATE riders SET active_load = 0, capacity = 2 WHERE user_id = $1',
        [RIDER_1],
      );

      const orderId = await createReadyOrder(`cancel-acc-${i}`);
      const offer = await dispatchOrder(orderId, {
        pool: testPool,
        redis: testRedis,
      });
      expect(offer).not.toBeNull();

      const [cancelRes, acceptRes] = await Promise.all([
        fetch(`${baseUrl}/api/orders/${orderId}/status`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${adminToken}`,
          },
          body: JSON.stringify({ status: 'CANCELLED' }),
        }),
        fetch(`${baseUrl}/api/riders/${RIDER_1}/offers/${offer!.id}/accept`, {
          method: 'POST',
          headers: { authorization: `Bearer ${rider1Token}` },
        }),
      ]);

      expect(cancelRes.status).toBe(200);
      expect([200, 409]).toContain(acceptRes.status);
      await assertDispatchInvariants();
    }
  });

  it('cancel racing timeout leaves cancelled order with no new offers (20 iterations)', async () => {
    await pingRider(RIDER_1, rider1Token, 12.9717, 77.5947);
    await pingRider(RIDER_2, rider2Token, 12.975, 77.595);

    for (let i = 0; i < 20; i++) {
      await testPool.query('DELETE FROM offers; DELETE FROM orders;');
      const orderId = await createReadyOrder(`cancel-to-${i}`);
      const ins = await testPool.query<{ id: string }>(
        `INSERT INTO offers (order_id, rider_id, status, expires_at)
         VALUES ($1, $2, 'PENDING', clock_timestamp() - interval '1 second')
         RETURNING id`,
        [orderId, RIDER_1],
      );
      const offerId = ins.rows[0]!.id;

      const [cancelRes] = await Promise.all([
        fetch(`${baseUrl}/api/orders/${orderId}/status`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${adminToken}`,
          },
          body: JSON.stringify({ status: 'CANCELLED' }),
        }),
        expireOffer(offerId, {
          pool: testPool,
          enqueueDispatch: async (id) => {
            await dispatchOrder(id, { pool: testPool, redis: testRedis });
          },
        }),
      ]);

      expect(cancelRes.status).toBe(200);
      const pendingCount = await testPool.query<{ c: number }>(
        `SELECT count(*)::int AS c FROM offers WHERE order_id = $1 AND status = 'PENDING'`,
        [orderId],
      );
      expect(pendingCount.rows[0]?.c).toBe(0);
      await assertDispatchInvariants();
    }
  });

  it('delivery freeing capacity while new offers are made never exceeds capacity (20 iterations)', async () => {
    await pingRider(RIDER_1, rider1Token, 12.9717, 77.5947);

    for (let i = 0; i < 20; i++) {
      await testPool.query('DELETE FROM offers; DELETE FROM orders;');
      await testPool.query(
        'UPDATE riders SET active_load = 2, capacity = 2 WHERE user_id = $1',
        [RIDER_1],
      );

      // Seed 2 PICKED_UP orders on RIDER_1
      const o1 = await createReadyOrder(`deliv-1-${i}`);
      const o2 = await createReadyOrder(`deliv-2-${i}`);
      await testPool.query(
        `UPDATE orders SET status = 'PICKED_UP', rider_id = $3 WHERE id IN ($1, $2)`,
        [o1, o2, RIDER_1],
      );

      const newOrderId = await createReadyOrder(`deliv-new-${i}`);

      const [deliverRes] = await Promise.all([
        fetch(`${baseUrl}/api/orders/${o1}/status`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${rider1Token}`,
          },
          body: JSON.stringify({ status: 'DELIVERED' }),
        }),
        dispatchOrder(newOrderId, { pool: testPool, redis: testRedis }),
      ]);

      expect(deliverRes.status).toBe(200);
      await assertDispatchInvariants();
    }
  });

  it('two sweepers running concurrently produce at most one pending offer per order (20 iterations)', async () => {
    await pingRider(RIDER_1, rider1Token, 12.9717, 77.5947);

    for (let i = 0; i < 20; i++) {
      await testPool.query('DELETE FROM offers; DELETE FROM orders;');
      await testPool.query(
        'UPDATE riders SET active_load = 0, capacity = 2 WHERE user_id = $1',
        [RIDER_1],
      );

      const o1 = await createReadyOrder(`sw-1-${i}`);
      const o2 = await createReadyOrder(`sw-2-${i}`);
      await testPool.query(
        `INSERT INTO offers (order_id, rider_id, status, expires_at)
         VALUES ($1, $2, 'PENDING', clock_timestamp() - interval '1 second')`,
        [o1, RIDER_2],
      );

      const deps1 = {
        pool: testPool,
        redis: testRedis,
        sweeperState: { stuckCursor: null } as SweeperState,
        enqueueDispatch: async (id: string) => {
          await dispatchOrder(id, { pool: testPool, redis: testRedis });
        },
      };
      const deps2 = {
        pool: testPool,
        redis: testRedis,
        sweeperState: { stuckCursor: null } as SweeperState,
        enqueueDispatch: async (id: string) => {
          await dispatchOrder(id, { pool: testPool, redis: testRedis });
        },
      };

      await Promise.all([runSweeper(deps1), runSweeper(deps2)]);

      const pendingForO2 = await testPool.query<{ c: number }>(
        `SELECT count(*)::int AS c FROM offers WHERE order_id = $1 AND status = 'PENDING'`,
        [o2],
      );
      expect(pendingForO2.rows[0]?.c).toBeLessThanOrEqual(1);
      await assertDispatchInvariants();
    }
  });

  it(
    'more orders than total rider capacity never over-offers or exceeds capacity (20 iterations)',
    async () => {
      await pingRider(RIDER_1, rider1Token, 12.9717, 77.5947);
      await pingRider(RIDER_2, rider2Token, 12.972, 77.595);

      for (let i = 0; i < 20; i++) {
        await testPool.query('DELETE FROM offers; DELETE FROM orders;');
        await testPool.query(
          'UPDATE riders SET active_load = 0, capacity = 2 WHERE user_id IN ($1, $2)',
          [RIDER_1, RIDER_2],
        );

        const orderIds = await Promise.all(
          Array.from({ length: 8 }, (_, j) => createReadyOrder(`over-${i}-${j}`)),
        );
        await Promise.all(
          orderIds.map((id) =>
            dispatchOrder(id, { pool: testPool, redis: testRedis }),
          ),
        );

        const offersCount = await testPool.query<{ c: number }>(
          `SELECT count(*)::int AS c FROM offers WHERE status = 'PENDING'`,
        );
        // SKIP LOCKED may defer some slots to the sweeper; never exceeds total capacity 4.
        expect(offersCount.rows[0]!.c).toBeGreaterThanOrEqual(1);
        expect(offersCount.rows[0]!.c).toBeLessThanOrEqual(4);

        await runSweeper({
          pool: testPool,
          redis: testRedis,
          sweeperState: { stuckCursor: null },
          enqueueDispatch: async (id) => {
            await dispatchOrder(id, { pool: testPool, redis: testRedis });
          },
        });
        const offersAfterSweep = await testPool.query<{ c: number }>(
          `SELECT count(*)::int AS c FROM offers WHERE status = 'PENDING'`,
        );
        expect(offersAfterSweep.rows[0]?.c).toBe(4);
        await assertDispatchInvariants();
      }
    },
    20_000,
  );

  it('sweeper cursor advances past 100 unassignable READY orders (including same-ms timestamps) without starvation', async () => {
    await pingRider(RIDER_1, rider1Token, 12.9717, 77.5947);

    // Insert 100 unassignable READY orders at REST_2 (no riders within 5 km)
    // sharing the same millisecond with distinct microsecond offsets.
    await testPool.query(
      `INSERT INTO orders (
         customer_id, restaurant_id, status, payment_status,
         total, items, drop_lat, drop_lng, idempotency_key, request_hash, created_at
       )
       SELECT
         $1, $2, 'READY', 'PAID',
         100, '[]'::jsonb, 12.97, 77.59,
         'stuck-' || g, 'hash-' || g,
         '2026-12-22T08:00:00.001000Z'::timestamptz + (g || ' microseconds')::interval
       FROM generate_series(1, 100) AS g`,
      [CUST_ID, REST_2],
    );

    // Insert 5 assignable READY orders at REST_1 (slightly newer)
    const assignableIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const id = await createReadyOrder(`assignable-${i}`, REST_1);
      assignableIds.push(id);
    }

    // Verify microsecond cursor does not repeat or skip orders sharing a millisecond
    const page1 = await findStuckReadyOrders(50, null, testPool);
    const page2 = await findStuckReadyOrders(50, page1.nextCursor, testPool);
    const page3 = await findStuckReadyOrders(50, page2.nextCursor, testPool);
    const allSwept = new Set([
      ...page1.orderIds,
      ...page2.orderIds,
      ...page3.orderIds,
    ]);
    expect(allSwept.size).toBe(105);

    // Run 2 sweeper ticks with LIMIT 100: tick 1 gets 1..100, tick 2 gets 101..105
    const sweeperState: SweeperState = { stuckCursor: null };
    const deps = {
      pool: testPool,
      redis: testRedis,
      sweeperState,
      enqueueDispatch: async (id: string) => {
        await dispatchOrder(id, { pool: testPool, redis: testRedis });
      },
    };

    await runSweeper(deps);
    await runSweeper(deps);

    const offersForAssignable = await testPool.query<{ c: number }>(
      `SELECT count(*)::int AS c FROM offers WHERE order_id = ANY($1::uuid[]) AND status = 'PENDING'`,
      [assignableIds],
    );
    expect(offersForAssignable.rows[0]?.c).toBe(2); // RIDER_1 capacity = 2, proving assignable orders were reached!
  });
});
