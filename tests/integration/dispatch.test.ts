import http from 'node:http';
import { Redis } from 'ioredis';
import { Pool } from 'pg';
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';
import { createApp } from '../../src/app.js';
import { signAccessToken } from '../../src/common/auth.js';
import { getEnv } from '../../src/config/env.js';
import { runMigrations } from '../../src/db/migrate.js';
import { startDispatchSystem } from '../../src/modules/dispatch/dispatch.queue.js';
import {
  dispatchOrder,
  expireOffer,
  orderChannel,
} from '../../src/modules/dispatch/dispatch.service.js';
import {
  RIDERS_GEO_KEY,
  RIDERS_LASTSEEN_KEY,
} from '../../src/modules/riders/riders.repo.js';

const TEST_DB_NAME = 'tomato_live_test';

function buildDbUrl(baseUrl: string, dbName: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  return url.toString();
}

let testPool: Pool;
let testRedis: Redis;
let baseUrl = '';
let closeServer: () => Promise<void>;

const CUST_ID = '10000000-0000-4000-8000-000000000001';
const REST_ID = '20000000-0000-4000-8000-000000000001';
const RIDER_1 = '30000000-0000-4000-8000-000000000001';
const RIDER_2 = '30000000-0000-4000-8000-000000000002';
const ADMIN_ID = '40000000-0000-4000-8000-000000000001';

let custToken = '';
let restToken = '';
let rider1Token = '';
let rider2Token = '';
let adminToken = '';

async function assertDispatchInvariants(): Promise<void> {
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

async function seedActors(): Promise<void> {
  await testPool.query(
    `INSERT INTO users (id, role, name) VALUES
      ($1, 'customer', 'Cust 1'),
      ($2, 'restaurant', 'Rest 1'),
      ($3, 'rider', 'Rider 1'),
      ($4, 'rider', 'Rider 2'),
      ($5, 'admin', 'Admin')`,
    [CUST_ID, REST_ID, RIDER_1, RIDER_2, ADMIN_ID],
  );
  await testPool.query(
    'INSERT INTO customers (user_id, lat, lng) VALUES ($1, 12.97, 77.59)',
    [CUST_ID],
  );
  await testPool.query(
    'INSERT INTO restaurants (user_id, lat, lng) VALUES ($1, 12.9716, 77.5946)',
    [REST_ID],
  );
  await testPool.query(
    `INSERT INTO riders (user_id, capacity, active_load) VALUES
      ($1, 2, 0),
      ($2, 2, 0)`,
    [RIDER_1, RIDER_2],
  );
}

async function createReadyOrder(key: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/orders`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${custToken}`,
      'idempotency-key': key,
    },
    body: JSON.stringify({
      restaurant_id: REST_ID,
      items: [{ name: 'Biryani', qty: 1, price: 250 }],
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

async function pingRider(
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
    max: 15,
    connectionTimeoutMillis: 2000,
  });
  testRedis = new Redis(env.REDIS_URL, {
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
  baseUrl = `http://127.0.0.1:${addr.port}`;
  closeServer = () =>
    new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close((err) => (err ? reject(err) : resolve()));
    });

  custToken = signAccessToken({ id: CUST_ID, role: 'customer' });
  restToken = signAccessToken({ id: REST_ID, role: 'restaurant' });
  rider1Token = signAccessToken({ id: RIDER_1, role: 'rider' });
  rider2Token = signAccessToken({ id: RIDER_2, role: 'rider' });
  adminToken = signAccessToken({ id: ADMIN_ID, role: 'admin' });
});

beforeEach(async () => {
  await testPool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(testPool);
  await seedActors();
  await testRedis.del(RIDERS_GEO_KEY, RIDERS_LASTSEEN_KEY);
});

afterAll(async () => {
  await closeServer();
  await testPool.end();
  await testRedis.quit();
});

describe('dispatch & offer races (integration)', () => {
  it('lists pending unexpired offers, supports idempotent accept, and publishes assignment event', async () => {
    await pingRider(RIDER_1, rider1Token, 12.9717, 77.5947);
    const orderId = await createReadyOrder('disp-1');

    const offer = await dispatchOrder(orderId, {
      pool: testPool,
      redis: testRedis,
    });
    expect(offer).not.toBeNull();

    // Wrong rider gets 403 on GET offers
    expect(
      (
        await fetch(`${baseUrl}/api/riders/${RIDER_1}/offers`, {
          headers: { authorization: `Bearer ${rider2Token}` },
        })
      ).status,
    ).toBe(403);

    const listRes = await fetch(`${baseUrl}/api/riders/${RIDER_1}/offers`, {
      headers: { authorization: `Bearer ${rider1Token}` },
    });
    expect(listRes.status).toBe(200);
    expect(await listRes.json()).toEqual({
      offers: [{ offer_id: offer!.id, order_id: orderId }],
    });

    const sub = testRedis.duplicate();
    const events: string[] = [];
    await sub.subscribe(orderChannel(orderId));
    sub.on('message', (_c, msg) => events.push(msg));

    try {
      const acceptRes = await fetch(
        `${baseUrl}/api/riders/${RIDER_1}/offers/${offer!.id}/accept`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${rider1Token}` },
        },
      );
      expect(acceptRes.status).toBe(200);
      const acceptedOrder = (await acceptRes.json()) as {
        id: string;
        rider_id: string;
        status: string;
      };
      expect(acceptedOrder.rider_id).toBe(RIDER_1);
      expect(acceptedOrder.status).toBe('READY');

      // Repeat of successful accept returns 200
      const repeatRes = await fetch(
        `${baseUrl}/api/riders/${RIDER_1}/offers/${offer!.id}/accept`,
        {
          method: 'POST',
          headers: { authorization: `Bearer ${rider1Token}` },
        },
      );
      expect(repeatRes.status).toBe(200);

      await new Promise((r) => setTimeout(r, 50));
      expect(events.length).toBe(1);
      expect(JSON.parse(events[0]!).rider_id).toBe(RIDER_1);
    } finally {
      await sub.quit();
    }

    await assertDispatchInvariants();
  });

  it('creates only one pending offer when 10 parallel workers dispatch the same order (20 iterations)', async () => {
    await pingRider(RIDER_1, rider1Token, 12.9717, 77.5947);
    await pingRider(RIDER_2, rider2Token, 12.975, 77.595);

    for (let i = 0; i < 20; i++) {
      await testPool.query('DELETE FROM offers; DELETE FROM orders;');
      const orderId = await createReadyOrder(`par-disp-${i}`);
      const results = await Promise.all(
        Array.from({ length: 10 }, () =>
          dispatchOrder(orderId, { pool: testPool, redis: testRedis }),
        ),
      );
      const created = results.filter((r) => r !== null);
      expect(created).toHaveLength(1);

      const dbOffers = await testPool.query<{ c: number }>(
        `SELECT count(*)::int AS c FROM offers WHERE order_id = $1 AND status = 'PENDING'`,
        [orderId],
      );
      expect(dbOffers.rows[0]?.c).toBe(1);
    }
    await assertDispatchInvariants();
  });

  it('many parallel accepts on one offer never assign twice and increment active_load once (20 iterations)', async () => {
    await pingRider(RIDER_1, rider1Token, 12.9717, 77.5947);

    for (let i = 0; i < 20; i++) {
      await testPool.query('UPDATE riders SET capacity = 100 WHERE user_id = $1', [
        RIDER_1,
      ]);
      const orderId = await createReadyOrder(`par-acc-${i}`);
      const offer = await dispatchOrder(orderId, {
        pool: testPool,
        redis: testRedis,
      });
      expect(offer).not.toBeNull();

      const responses = await Promise.all(
        Array.from({ length: 6 }, () =>
          fetch(`${baseUrl}/api/riders/${RIDER_1}/offers/${offer!.id}/accept`, {
            method: 'POST',
            headers: { authorization: `Bearer ${rider1Token}` },
          }),
        ),
      );
      for (const r of responses) {
        expect(r.status).toBe(200);
      }

      const loadRes = await testPool.query<{ active_load: number }>(
        'SELECT active_load FROM riders WHERE user_id = $1',
        [RIDER_1],
      );
      expect(loadRes.rows[0]?.active_load).toBe(i + 1);
      await assertDispatchInvariants();
    }
  });

  it('one rider accepting several orders in parallel never exceeds capacity (20 iterations)', async () => {
    await pingRider(RIDER_1, rider1Token, 12.9717, 77.5947);

    for (let i = 0; i < 20; i++) {
      await testPool.query('DELETE FROM offers; DELETE FROM orders;');
      await testPool.query(
        'UPDATE riders SET active_load = 0, capacity = 2 WHERE user_id = $1',
        [RIDER_1],
      );

      const offerIds: string[] = [];
      for (let j = 0; j < 4; j++) {
        const orderId = await createReadyOrder(`cap-${i}-${j}`);
        const ins = await testPool.query<{ id: string }>(
          `INSERT INTO offers (order_id, rider_id, status, expires_at)
           VALUES ($1, $2, 'PENDING', clock_timestamp() + interval '30 seconds')
           RETURNING id`,
          [orderId, RIDER_1],
        );
        offerIds.push(ins.rows[0]!.id);
      }

      const responses = await Promise.all(
        offerIds.map((offerId) =>
          fetch(`${baseUrl}/api/riders/${RIDER_1}/offers/${offerId}/accept`, {
            method: 'POST',
            headers: { authorization: `Bearer ${rider1Token}` },
          }),
        ),
      );
      const okCount = responses.filter((r) => r.status === 200).length;
      const fullCount = responses.filter((r) => r.status === 409).length;
      expect(okCount).toBe(2);
      expect(fullCount).toBe(2);
      await assertDispatchInvariants();
    }
  });

  it('accept racing timeout gives exactly one outcome (20 iterations)', async () => {
    for (let i = 0; i < 20; i++) {
      await testPool.query('DELETE FROM offers; DELETE FROM orders;');
      await testPool.query(
        'UPDATE riders SET active_load = 0, capacity = 2 WHERE user_id = $1',
        [RIDER_1],
      );

      const orderId = await createReadyOrder(`race-exp-${i}`);
      const ins = await testPool.query<{ id: string }>(
        `INSERT INTO offers (order_id, rider_id, status, expires_at)
         VALUES ($1, $2, 'PENDING', clock_timestamp() - interval '1 millisecond')
         RETURNING id`,
        [orderId, RIDER_1],
      );
      const offerId = ins.rows[0]!.id;

      // Also test live boundary: half with slight future, half with past
      if (i % 2 === 0) {
        await testPool.query(
          `UPDATE offers SET expires_at = clock_timestamp() + interval '20 milliseconds' WHERE id = $1`,
          [offerId],
        );
        await new Promise((r) => setTimeout(r, 20));
      }

      const [acceptRes, expiredOrderId] = await Promise.all([
        fetch(`${baseUrl}/api/riders/${RIDER_1}/offers/${offerId}/accept`, {
          method: 'POST',
          headers: { authorization: `Bearer ${rider1Token}` },
        }),
        expireOffer(offerId, { pool: testPool }),
      ]);

      if (acceptRes.status === 200) {
        expect(expiredOrderId).toBeNull();
      } else {
        expect(acceptRes.status).toBe(409);
      }
      await assertDispatchInvariants();
    }
  });

  it('rejects late accept even before expire job runs, moves expired offer to next rider, and rejects cancelled order', async () => {
    await pingRider(RIDER_1, rider1Token, 12.9717, 77.5947);
    await pingRider(RIDER_2, rider2Token, 12.975, 77.595);

    const orderId = await createReadyOrder('expire-next');
    const offer1 = await dispatchOrder(orderId, {
      pool: testPool,
      redis: testRedis,
    });
    expect(offer1?.rider_id).toBe(RIDER_1);

    // Force expiry in DB without running expire job yet
    await testPool.query(
      `UPDATE offers SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`,
      [offer1!.id],
    );

    const lateAccept = await fetch(
      `${baseUrl}/api/riders/${RIDER_1}/offers/${offer1!.id}/accept`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${rider1Token}` },
      },
    );
    expect(lateAccept.status).toBe(409);
    expect(((await lateAccept.json()) as { error: { code: string } }).error.code).toBe(
      'OFFER_EXPIRED',
    );

    // Expire offer -> re-dispatch -> offered to RIDER_2
    let redispatchedOrderId: string | null = null;
    await expireOffer(offer1!.id, {
      pool: testPool,
      enqueueDispatch: async (id) => {
        redispatchedOrderId = id;
      },
    });
    expect(redispatchedOrderId).toBe(orderId);

    const offer2 = await dispatchOrder(orderId, {
      pool: testPool,
      redis: testRedis,
    });
    expect(offer2?.rider_id).toBe(RIDER_2);

    // Cancel order -> RIDER_2 cannot accept (409 ORDER_UNAVAILABLE)
    const cancelRes = await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ status: 'CANCELLED' }),
    });
    expect(cancelRes.status).toBe(200);

    const acceptCancelled = await fetch(
      `${baseUrl}/api/riders/${RIDER_2}/offers/${offer2!.id}/accept`,
      {
        method: 'POST',
        headers: { authorization: `Bearer ${rider2Token}` },
      },
    );
    expect(acceptCancelled.status).toBe(409);
    expect(
      ((await acceptCancelled.json()) as { error: { code: string } }).error.code,
    ).toBe('ORDER_UNAVAILABLE');
    expect(restToken.length).toBeGreaterThan(0);
    await assertDispatchInvariants();
  });

  it('recovers sweeper schedule and stuck READY orders after Redis flush, and re-offers after expire job', async () => {
    const queueName = `dispatch-test-${Date.now()}`;
    const system = await startDispatchSystem({
      queueName,
      pool: testPool,
      redis: testRedis,
      sweeperIntervalMs: 300,
      concurrency: 10,
    });

    try {
      await pingRider(RIDER_1, rider1Token, 12.9717, 77.5947);
      const orderId = await createReadyOrder('flush-recover');

      // Flush Redis (simulating Render Key Value restart wiping schedules)
      await testRedis.flushdb();
      await pingRider(RIDER_1, rider1Token, 12.9717, 77.5947);
      await system.ensureSweeperScheduled();

      // Wait up to 3s for sweeper to pick up the stuck READY order and create an offer
      let offerFound = false;
      for (let i = 0; i < 15; i++) {
        const res = await testPool.query<{ id: string }>(
          `SELECT id FROM offers WHERE order_id = $1 AND status = 'PENDING'`,
          [orderId],
        );
        if ((res.rowCount ?? 0) > 0) {
          offerFound = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      expect(offerFound).toBe(true);

      // Now expire that offer via BullMQ delayed job and verify it is re-offered to RIDER_2
      const offer1Res = await testPool.query<{ id: string }>(
        `SELECT id FROM offers WHERE order_id = $1 AND status = 'PENDING'`,
        [orderId],
      );
      await pingRider(RIDER_2, rider2Token, 12.975, 77.595);
      await testPool.query(
        `UPDATE offers SET expires_at = clock_timestamp() - interval '1 second' WHERE id = $1`,
        [offer1Res.rows[0]!.id],
      );
      await system.enqueueExpire(offer1Res.rows[0]!.id, 50);

      let reOfferedToRider2 = false;
      for (let i = 0; i < 15; i++) {
        const res = await testPool.query<{ rider_id: string }>(
          `SELECT rider_id FROM offers WHERE order_id = $1 AND status = 'PENDING'`,
          [orderId],
        );
        if (res.rows[0]?.rider_id === RIDER_2) {
          reOfferedToRider2 = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      expect(reOfferedToRider2).toBe(true);
    } finally {
      await system.close();
    }
    await assertDispatchInvariants();
  });
});
