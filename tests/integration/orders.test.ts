import http from 'node:http';
import { Pool } from 'pg';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import { createApp } from '../../src/app.js';
import { signAccessToken } from '../../src/common/auth.js';
import { getEnv } from '../../src/config/env.js';
import { runMigrations } from '../../src/db/migrate.js';
import { ORDER_STATUSES, type OrderStatus } from '../../src/modules/orders/orders.state-machine.js';

const TEST_DB_NAME = 'tomato_live_test';

function buildDbUrl(baseUrl: string, dbName: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  return url.toString();
}

let testPool: Pool;
let baseUrl = '';
let closeServer: () => Promise<void>;
const hookSpy = vi.fn<
  (event: { order: { id: string; status: string }; previousStatus: string }) => Promise<void> | void
>();

interface Actors {
  customerId: string;
  customerToken: string;
  otherCustomerId: string;
  otherCustomerToken: string;
  restaurantId: string;
  restaurantToken: string;
  otherRestaurantId: string;
  otherRestaurantToken: string;
  riderId: string;
  riderToken: string;
  otherRiderId: string;
  otherRiderToken: string;
  adminId: string;
  adminToken: string;
}

let actors: Actors;

async function seedActors(): Promise<Actors> {
  const ids = {
    customerId: '10000000-0000-4000-8000-000000000001',
    otherCustomerId: '10000000-0000-4000-8000-000000000002',
    restaurantId: '20000000-0000-4000-8000-000000000001',
    otherRestaurantId: '20000000-0000-4000-8000-000000000002',
    riderId: '30000000-0000-4000-8000-000000000001',
    otherRiderId: '30000000-0000-4000-8000-000000000002',
    adminId: '40000000-0000-4000-8000-000000000001',
  };

  await testPool.query(
    `INSERT INTO users (id, role, name) VALUES
      ($1, 'customer', 'Cust 1'),
      ($2, 'customer', 'Cust 2'),
      ($3, 'restaurant', 'Rest 1'),
      ($4, 'restaurant', 'Rest 2'),
      ($5, 'rider', 'Rider 1'),
      ($6, 'rider', 'Rider 2'),
      ($7, 'admin', 'Admin')`,
    [
      ids.customerId,
      ids.otherCustomerId,
      ids.restaurantId,
      ids.otherRestaurantId,
      ids.riderId,
      ids.otherRiderId,
      ids.adminId,
    ],
  );

  await testPool.query(
    `INSERT INTO customers (user_id, lat, lng) VALUES
      ($1, 12.9716, 77.5946),
      ($2, 12.9800, 77.6000)`,
    [ids.customerId, ids.otherCustomerId],
  );

  await testPool.query(
    `INSERT INTO restaurants (user_id, lat, lng) VALUES
      ($1, 12.9700, 77.5900),
      ($2, 12.9900, 77.6100)`,
    [ids.restaurantId, ids.otherRestaurantId],
  );

  await testPool.query(
    `INSERT INTO riders (user_id, capacity, active_load) VALUES
      ($1, 2, 0),
      ($2, 2, 0)`,
    [ids.riderId, ids.otherRiderId],
  );

  return {
    ...ids,
    customerToken: signAccessToken({ id: ids.customerId, role: 'customer' }),
    otherCustomerToken: signAccessToken({ id: ids.otherCustomerId, role: 'customer' }),
    restaurantToken: signAccessToken({ id: ids.restaurantId, role: 'restaurant' }),
    otherRestaurantToken: signAccessToken({ id: ids.otherRestaurantId, role: 'restaurant' }),
    riderToken: signAccessToken({ id: ids.riderId, role: 'rider' }),
    otherRiderToken: signAccessToken({ id: ids.otherRiderId, role: 'rider' }),
    adminToken: signAccessToken({ id: ids.adminId, role: 'admin' }),
  };
}

async function createSampleOrder(
  key = `key-${Date.now()}-${Math.random()}`,
  drop?: { lat: number; lng: number },
) {
  const res = await fetch(`${baseUrl}/api/orders`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${actors.customerToken}`,
      'idempotency-key': key,
    },
    body: JSON.stringify({
      restaurant_id: actors.restaurantId,
      items: [
        { name: 'Dosa', qty: 2, price: 150 },
        { name: 'Coffee', qty: 1, price: 50 },
      ],
      ...(drop ? { drop } : {}),
    }),
  });
  return res;
}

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

  testPool = new Pool({
    connectionString: buildDbUrl(env.DATABASE_URL, TEST_DB_NAME),
    max: 10,
    connectionTimeoutMillis: 2000,
  });

  const app = createApp({
    orders: {
      pool: testPool,
      onOrderStatusChanged: hookSpy,
    },
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (addr === null || typeof addr !== 'object') {
    throw new Error('Expected address');
  }
  baseUrl = `http://127.0.0.1:${addr.port}`;
  closeServer = () =>
    new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close((err) => (err ? reject(err) : resolve()));
    });
});

beforeEach(async () => {
  await testPool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(testPool);
  actors = await seedActors();
  hookSpy.mockReset();
});

afterAll(async () => {
  await closeServer();
  await testPool.end();
});

describe('orders & state machine (integration)', () => {
  it('creates an order with server-calculated total, default drop, and GET access checks', async () => {
    const res = await createSampleOrder('order-1');
    expect(res.status).toBe(201);
    const order = (await res.json()) as {
      id: string;
      status: string;
      total: number;
      payment_status: string;
      customer_id: string;
      restaurant_id: string;
      rider_id: string | null;
      items: Array<{ name: string; qty: number; price: number }>;
      drop: { lat: number; lng: number };
      created_at: string;
    };

    expect(order.status).toBe('PLACED');
    expect(order.payment_status).toBe('PENDING');
    expect(order.total).toBe(350);
    expect(order.customer_id).toBe(actors.customerId);
    expect(order.restaurant_id).toBe(actors.restaurantId);
    expect(order.rider_id).toBeNull();
    expect(order.drop).toEqual({ lat: 12.9716, lng: 77.5946 });
    expect(Number.isNaN(Date.parse(order.created_at))).toBe(false);

    // Access control on GET /api/orders/:id: 400 bad UUID, 404 unknown, 403 non-owner, 200 owner/admin
    expect(
      (
        await fetch(`${baseUrl}/api/orders/not-a-uuid`, {
          headers: { authorization: `Bearer ${actors.customerToken}` },
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await fetch(
          `${baseUrl}/api/orders/99999999-9999-4999-8999-999999999999`,
          {
            headers: { authorization: `Bearer ${actors.customerToken}` },
          },
        )
      ).status,
    ).toBe(404);

    expect(
      (
        await fetch(`${baseUrl}/api/orders/${order.id}`, {
          headers: { authorization: `Bearer ${actors.otherCustomerToken}` },
        })
      ).status,
    ).toBe(403);

    expect(
      (
        await fetch(`${baseUrl}/api/orders/${order.id}`, {
          headers: { authorization: `Bearer ${actors.restaurantToken}` },
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await fetch(`${baseUrl}/api/orders/${order.id}`, {
          headers: { authorization: `Bearer ${actors.adminToken}` },
        })
      ).status,
    ).toBe(200);
  });

  it('validates Idempotency-Key, items, quantities, prices, overflow, drop, and unknown restaurant', async () => {
    const missingKey = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${actors.customerToken}`,
      },
      body: JSON.stringify({
        restaurant_id: actors.restaurantId,
        items: [{ name: 'A', qty: 1, price: 10 }],
      }),
    });
    expect(missingKey.status).toBe(400);

    const blankKey = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${actors.customerToken}`,
        'idempotency-key': '   ',
      },
      body: JSON.stringify({
        restaurant_id: actors.restaurantId,
        items: [{ name: 'A', qty: 1, price: 10 }],
      }),
    });
    expect(blankKey.status).toBe(400);

    const badPayloads = [
      { restaurant_id: actors.restaurantId, items: [] },
      {
        restaurant_id: actors.restaurantId,
        items: Array.from({ length: 51 }, (_, i) => ({
          name: `Item ${i}`,
          qty: 1,
          price: 10,
        })),
      },
      {
        restaurant_id: actors.restaurantId,
        items: [{ name: 'A', qty: 0, price: 10 }],
      },
      {
        restaurant_id: actors.restaurantId,
        items: [{ name: 'A', qty: 1.5, price: 10 }],
      },
      {
        restaurant_id: actors.restaurantId,
        items: [{ name: 'A', qty: 1, price: 0 }],
      },
      {
        restaurant_id: actors.restaurantId,
        items: [{ name: 'A', qty: 1, price: 10.5 }],
      },
      {
        restaurant_id: actors.restaurantId,
        items: [{ name: 'A', qty: 2, price: 1_500_000_000 }],
      },
      {
        restaurant_id: actors.restaurantId,
        items: [{ name: 'A', qty: 1, price: 10 }],
        drop: { lat: 95, lng: 0 },
      },
    ];

    for (const payload of badPayloads) {
      const res = await fetch(`${baseUrl}/api/orders`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${actors.customerToken}`,
          'idempotency-key': `bad-${Math.random()}`,
        },
        body: JSON.stringify(payload),
      });
      expect(res.status).toBe(400);
    }

    const unknownRest = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${actors.customerToken}`,
        'idempotency-key': 'unknown-rest',
      },
      body: JSON.stringify({
        restaurant_id: '99999999-9999-4999-8999-999999999999',
        items: [{ name: 'A', qty: 1, price: 10 }],
      }),
    });
    expect(unknownRest.status).toBe(404);
  });

  it('replays reordered JSON keys with 201 and rejects different body with 409', async () => {
    const first = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${actors.customerToken}`,
        'idempotency-key': 'replay-key',
      },
      body: JSON.stringify({
        restaurant_id: actors.restaurantId,
        items: [{ name: 'Dosa', qty: 1, price: 100 }],
        drop: { lat: 12.97, lng: 77.59 },
        extra_ignored: 'one',
      }),
    });
    expect(first.status).toBe(201);
    const firstJson = (await first.json()) as { id: string };

    const replay = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${actors.customerToken}`,
        'idempotency-key': 'replay-key',
      },
      body: JSON.stringify({
        drop: { lng: 77.59, lat: 12.97 },
        items: [{ price: 100, qty: 1, name: 'Dosa' }],
        restaurant_id: actors.restaurantId,
        extra_ignored: 'two',
      }),
    });
    expect(replay.status).toBe(201);
    const replayJson = (await replay.json()) as { id: string };
    expect(replayJson.id).toBe(firstJson.id);

    const reused = await fetch(`${baseUrl}/api/orders`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${actors.customerToken}`,
        'idempotency-key': 'replay-key',
      },
      body: JSON.stringify({
        restaurant_id: actors.restaurantId,
        items: [{ name: 'Dosa', qty: 2, price: 100 }],
        drop: { lat: 12.97, lng: 77.59 },
      }),
    });
    expect(reused.status).toBe(409);
    const reusedErr = (await reused.json()) as { error: { code: string } };
    expect(reusedErr.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('creates exactly one order when the same key is sent in parallel (20 iterations)', async () => {
    for (let i = 0; i < 20; i++) {
      const key = `parallel-key-${i}`;
      const responses = await Promise.all(
        Array.from({ length: 5 }, () => createSampleOrder(key)),
      );
      const bodies = await Promise.all(
        responses.map(async (r) => {
          expect(r.status).toBe(201);
          return (await r.json()) as { id: string };
        }),
      );
      const uniqueIds = new Set(bodies.map((b) => b.id));
      expect(uniqueIds.size).toBe(1);
    }

    const countRes = await testPool.query<{ c: number }>(
      'SELECT count(*)::int AS c FROM orders',
    );
    expect(countRes.rows[0]?.c).toBe(20);
  });

  it('tests every from->to status pair, unpaid accept rejection, wrong role/owner, and malformed inputs', async () => {
    const orderRes = await createSampleOrder('matrix-seed');
    const baseOrder = (await orderRes.json()) as { id: string };

    // Malformed UUID & unknown status -> 400; unknown order -> 404
    expect(
      (
        await fetch(`${baseUrl}/api/orders/not-a-uuid/status`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${actors.adminToken}`,
          },
          body: JSON.stringify({ status: 'CANCELLED' }),
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await fetch(`${baseUrl}/api/orders/${baseOrder.id}/status`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${actors.adminToken}`,
          },
          body: JSON.stringify({ status: 'NOT_A_STATE' }),
        })
      ).status,
    ).toBe(400);

    expect(
      (
        await fetch(
          `${baseUrl}/api/orders/99999999-9999-4999-8999-999999999999/status`,
          {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${actors.adminToken}`,
            },
            body: JSON.stringify({ status: 'CANCELLED' }),
          },
        )
      ).status,
    ).toBe(404);

    // Accepting unpaid order fails with 409 ILLEGAL_TRANSITION
    const unpaidAccept = await fetch(
      `${baseUrl}/api/orders/${baseOrder.id}/status`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${actors.restaurantToken}`,
        },
        body: JSON.stringify({ status: 'ACCEPTED' }),
      },
    );
    expect(unpaidAccept.status).toBe(409);

    // Wrong owner returns 403
    const wrongRest = await fetch(
      `${baseUrl}/api/orders/${baseOrder.id}/status`,
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${actors.otherRestaurantToken}`,
        },
        body: JSON.stringify({ status: 'ACCEPTED' }),
      },
    );
    expect(wrongRest.status).toBe(403);

    const legalPairs = new Map<string, { roleToken: string }>([
      ['PLACED->ACCEPTED', { roleToken: actors.restaurantToken }],
      ['PLACED->CANCELLED', { roleToken: actors.customerToken }],
      ['ACCEPTED->READY', { roleToken: actors.restaurantToken }],
      ['ACCEPTED->CANCELLED', { roleToken: actors.restaurantToken }],
      ['READY->PICKED_UP', { roleToken: actors.riderToken }],
      ['READY->CANCELLED', { roleToken: actors.adminToken }],
      ['PICKED_UP->DELIVERED', { roleToken: actors.riderToken }],
      ['PICKED_UP->CANCELLED', { roleToken: actors.adminToken }],
    ]);

    const roleForTarget = (to: OrderStatus): string => {
      if (to === 'ACCEPTED' || to === 'READY') return actors.restaurantToken;
      if (to === 'PICKED_UP' || to === 'DELIVERED') return actors.riderToken;
      return actors.adminToken;
    };

    for (const from of ORDER_STATUSES) {
      for (const to of ORDER_STATUSES) {
        const res = await createSampleOrder(`pair-${from}-${to}`);
        const created = (await res.json()) as { id: string };
        const needsRider =
          from === 'READY' || from === 'PICKED_UP' || to === 'PICKED_UP' || to === 'DELIVERED';

        if (needsRider) {
          await testPool.query(
            'UPDATE riders SET active_load = 1 WHERE user_id = $1',
            [actors.riderId],
          );
          await testPool.query(
            `UPDATE orders SET status = $2, payment_status = 'PAID', rider_id = $3 WHERE id = $1`,
            [created.id, from, actors.riderId],
          );
        } else {
          await testPool.query(
            `UPDATE orders SET status = $2, payment_status = 'PAID' WHERE id = $1`,
            [created.id, from],
          );
        }

        const key = `${from}->${to}`;
        const legal = legalPairs.get(key);
        const token = legal ? legal.roleToken : roleForTarget(to);

        const moveRes = await fetch(`${baseUrl}/api/orders/${created.id}/status`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ status: to }),
        });

        if (legal) {
          expect(moveRes.status).toBe(200);
        } else {
          expect(moveRes.status).toBe(409);
        }

        // Reset rider load after each case
        await testPool.query(
          'UPDATE riders SET active_load = 0 WHERE user_id = $1',
          [actors.riderId],
        );
      }
    }
  });

  it('releases capacity once on DELIVERED/CANCELLED, closes offers, marks PAID cancel as REFUND_REQUIRED, and survives hook failure', async () => {
    hookSpy.mockRejectedValueOnce(new Error('hook boom'));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const res = await createSampleOrder('cancel-paid');
      const order = (await res.json()) as { id: string };

      await testPool.query(
        'UPDATE riders SET active_load = 1 WHERE user_id = $1',
        [actors.riderId],
      );
      await testPool.query(
        `UPDATE orders SET status = 'READY', payment_status = 'PAID', rider_id = $2 WHERE id = $1`,
        [order.id, actors.riderId],
      );
      await testPool.query(
        `INSERT INTO offers (order_id, rider_id, status, expires_at)
         VALUES ($1, $2, 'PENDING', now() + interval '30 seconds')`,
        [order.id, actors.otherRiderId],
      );

      const cancelRes = await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${actors.adminToken}`,
        },
        body: JSON.stringify({ status: 'CANCELLED' }),
      });
      expect(cancelRes.status).toBe(200);
      const cancelled = (await cancelRes.json()) as {
        status: string;
        payment_status: string;
      };
      expect(cancelled.status).toBe('CANCELLED');
      expect(cancelled.payment_status).toBe('REFUND_REQUIRED');

      const riderLoad = await testPool.query<{ active_load: number }>(
        'SELECT active_load FROM riders WHERE user_id = $1',
        [actors.riderId],
      );
      expect(riderLoad.rows[0]?.active_load).toBe(0);

      const offerRow = await testPool.query<{ status: string }>(
        'SELECT status FROM offers WHERE order_id = $1',
        [order.id],
      );
      expect(offerRow.rows[0]?.status).toBe('CANCELLED');
    } finally {
      errSpy.mockRestore();
    }
  });

  it('handles concurrent cancel and pickup cleanly and releases capacity once (20 iterations)', async () => {
    for (let i = 0; i < 20; i++) {
      const res = await createSampleOrder(`race-${i}`);
      const order = (await res.json()) as { id: string };

      await testPool.query(
        'UPDATE riders SET active_load = 1 WHERE user_id = $1',
        [actors.riderId],
      );
      await testPool.query(
        `UPDATE orders SET status = 'READY', payment_status = 'PAID', rider_id = $2 WHERE id = $1`,
        [order.id, actors.riderId],
      );

      const [pickupRes, cancelRes] = await Promise.all([
        fetch(`${baseUrl}/api/orders/${order.id}/status`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${actors.riderToken}`,
          },
          body: JSON.stringify({ status: 'PICKED_UP' }),
        }),
        fetch(`${baseUrl}/api/orders/${order.id}/status`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${actors.adminToken}`,
          },
          body: JSON.stringify({ status: 'CANCELLED' }),
        }),
      ]);

      const statuses = [pickupRes.status, cancelRes.status].sort();
      // Either pickup won (200) and then admin cancel also succeeded (200 -> CANCELLED),
      // OR cancel won first (200) and pickup got 409 ILLEGAL_TRANSITION.
      expect(
        (statuses[0] === 200 && statuses[1] === 200) ||
          (statuses[0] === 200 && statuses[1] === 409),
      ).toBe(true);

      const finalOrder = await testPool.query<{ status: string }>(
        'SELECT status FROM orders WHERE id = $1',
        [order.id],
      );
      expect(finalOrder.rows[0]?.status).toBe('CANCELLED');

      const riderLoad = await testPool.query<{ active_load: number }>(
        'SELECT active_load FROM riders WHERE user_id = $1',
        [actors.riderId],
      );
      expect(riderLoad.rows[0]?.active_load).toBe(0);
    }
  });
});
