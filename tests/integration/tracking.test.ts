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
import { dispatchOrder } from '../../src/modules/dispatch/dispatch.service.js';
import {
  RIDERS_GEO_KEY,
  RIDERS_LASTSEEN_KEY,
} from '../../src/modules/riders/riders.repo.js';
import {
  orderChannel,
  publishOrderStatus,
  TrackingPubSub,
} from '../../src/modules/tracking/tracking.pubsub.js';

const TEST_DB_NAME = 'tomato_live_test';

function buildDbUrl(baseUrl: string, dbName: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  return url.toString();
}

interface SseEvent {
  event: string;
  data: Record<string, unknown>;
}

class SseReader {
  private readonly reader: ReadableStreamDefaultReader<Uint8Array>;
  private readonly decoder = new TextDecoder();
  private buffer = '';
  readonly events: SseEvent[] = [];
  private waiters: Array<() => void> = [];
  private ended = false;

  constructor(res: Response) {
    if (!res.body) {
      throw new Error('Expected response body');
    }
    this.reader = res.body.getReader();
    void this.pump();
  }

  private async pump(): Promise<void> {
    try {
      while (true) {
        const { done, value } = await this.reader.read();
        if (done) {
          this.ended = true;
          this.notify();
          break;
        }
        this.buffer += this.decoder.decode(value, { stream: true });
        let idx = this.buffer.indexOf('\n\n');
        while (idx !== -1) {
          const chunk = this.buffer.slice(0, idx);
          this.buffer = this.buffer.slice(idx + 2);
          this.parseChunk(chunk);
          idx = this.buffer.indexOf('\n\n');
        }
      }
    } catch {
      this.ended = true;
      this.notify();
    }
  }

  private parseChunk(chunk: string): void {
    const lines = chunk.split('\n');
    let event = '';
    let dataLine = '';
    for (const line of lines) {
      if (line.startsWith(':')) continue;
      if (line.startsWith('event: ')) event = line.slice(7);
      if (line.startsWith('data: ')) dataLine = line.slice(6);
    }
    if (event && dataLine) {
      this.events.push({
        event,
        data: JSON.parse(dataLine) as Record<string, unknown>,
      });
      this.notify();
    }
  }

  private notify(): void {
    for (const w of this.waiters.splice(0)) {
      w();
    }
  }

  async waitForCount(count: number, timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.events.length < count) {
      if (this.ended) {
        throw new Error(
          `Stream ended with ${this.events.length} events (expected ${count})`,
        );
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          `Timed out waiting for ${count} SSE events (got ${this.events.length})`,
        );
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(remaining, 100));
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  async waitForEnd(timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!this.ended) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error('Timed out waiting for SSE stream to end');
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.min(remaining, 100));
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  async cancel(): Promise<void> {
    await this.reader.cancel();
  }
}

let testPool: Pool;
let testRedis: Redis;
let pubsub: TrackingPubSub;
let baseUrl = '';
let server: http.Server;
let fakeNowMs = 1_700_000_000_000;
let beforeSnapshotHook: (() => Promise<void>) | undefined;

const CUST_1 = '10000000-0000-4000-8000-000000000001';
const CUST_2 = '10000000-0000-4000-8000-000000000002';
const REST_1 = '20000000-0000-4000-8000-000000000001';
const RIDER_1 = '30000000-0000-4000-8000-000000000001';
const ADMIN_1 = '40000000-0000-4000-8000-000000000001';

let cust1Token = '';
let cust2Token = '';
let restToken = '';
let riderToken = '';
let adminToken = '';

async function seedActors(): Promise<void> {
  await testPool.query(
    `INSERT INTO users (id, role, name) VALUES
      ($1, 'customer', 'Cust 1'),
      ($2, 'customer', 'Cust 2'),
      ($3, 'restaurant', 'Rest 1'),
      ($4, 'rider', 'Rider 1'),
      ($5, 'admin', 'Admin 1')`,
    [CUST_1, CUST_2, REST_1, RIDER_1, ADMIN_1],
  );
  await testPool.query(
    `INSERT INTO customers (user_id, lat, lng) VALUES
      ($1, 12.9816, 77.6046),
      ($2, 12.9900, 77.6100)`,
    [CUST_1, CUST_2],
  );
  await testPool.query(
    'INSERT INTO restaurants (user_id, lat, lng) VALUES ($1, 12.9716, 77.5946)',
    [REST_1],
  );
  await testPool.query(
    'INSERT INTO riders (user_id, capacity, active_load) VALUES ($1, 2, 0)',
    [RIDER_1],
  );
}

async function createPaidOrder(key: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/orders`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${cust1Token}`,
      'idempotency-key': key,
    },
    body: JSON.stringify({
      restaurant_id: REST_1,
      items: [{ name: 'Dosa', qty: 1, price: 120 }],
    }),
  });
  expect(res.status).toBe(201);
  const order = (await res.json()) as { id: string };
  await testPool.query(
    `UPDATE orders SET payment_status = 'PAID', version = 2 WHERE id = $1`,
    [order.id],
  );
  return order.id;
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
  testRedis = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: 1,
    connectTimeout: 2000,
    commandTimeout: 2000,
  });
  pubsub = new TrackingPubSub(env.REDIS_URL);

  const app = createApp({
    orders: {
      pool: testPool,
      onOrderStatusChanged: async ({ order, version }) => {
        await publishOrderStatus(order, version, testRedis);
      },
    },
    riders: {
      redis: testRedis,
      nowMs: () => fakeNowMs,
    },
    dispatch: {
      pool: testPool,
      redis: testRedis,
      nowMs: () => fakeNowMs,
    },
    tracking: {
      pool: testPool,
      redis: testRedis,
      pubsub,
      nowMs: () => fakeNowMs,
      heartbeatIntervalMs: 120,
      beforeSnapshotLoad: async () => {
        if (beforeSnapshotHook) {
          await beforeSnapshotHook();
        }
      },
    },
  });

  server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (addr === null || typeof addr !== 'object') {
    throw new Error('Expected address');
  }
  baseUrl = `http://127.0.0.1:${addr.port}`;

  cust1Token = signAccessToken({ id: CUST_1, role: 'customer' });
  cust2Token = signAccessToken({ id: CUST_2, role: 'customer' });
  restToken = signAccessToken({ id: REST_1, role: 'restaurant' });
  riderToken = signAccessToken({ id: RIDER_1, role: 'rider' });
  adminToken = signAccessToken({ id: ADMIN_1, role: 'admin' });
});

beforeEach(async () => {
  fakeNowMs = 1_700_000_000_000;
  beforeSnapshotHook = undefined;
  await testPool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(testPool);
  await seedActors();
  await testRedis.del(RIDERS_GEO_KEY, RIDERS_LASTSEEN_KEY);
});

afterAll(async () => {
  await pubsub.close();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await testPool.end();
  await testRedis.quit();
});

describe('GET /api/orders/:id/track SSE (integration)', () => {
  it('enforces 403 for another customer before opening stream and cleans up on disconnect', async () => {
    const orderId = await createPaidOrder('trk-auth');
    const forbidden = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
      headers: { authorization: `Bearer ${cust2Token}` },
    });
    expect(forbidden.status).toBe(403);

    const res = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
      headers: { authorization: `Bearer ${cust1Token}` },
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/event-stream');
    expect(res.headers.get('x-accel-buffering')).toBe('no');

    const reader = new SseReader(res);
    await reader.waitForCount(1);
    expect(reader.events[0]?.event).toBe('snapshot');
    expect(pubsub.listenerCount(orderChannel(orderId))).toBe(1);

    await reader.cancel();
    await new Promise((r) => setTimeout(r, 80));
    expect(pubsub.listenerCount(orderChannel(orderId))).toBe(0);
    expect(pubsub.activeChannelCount()).toBe(0);
  });

  it('streams snapshot, status changes, assignment, moving rider ETA, and closes on DELIVERED', async () => {
    const orderId = await createPaidOrder('trk-flow');
    await fetch(`${baseUrl}/api/riders/${RIDER_1}/location`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${riderToken}`,
      },
      body: JSON.stringify({ lat: 12.96, lng: 77.58 }),
    });

    const sseRes = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
      headers: { authorization: `Bearer ${cust1Token}` },
    });
    const reader = new SseReader(sseRes);
    await reader.waitForCount(1);
    expect(reader.events[0]).toEqual({
      event: 'snapshot',
      data: {
        order_id: orderId,
        status: 'PLACED',
        version: 2,
        location: null,
        eta_seconds: null,
      },
    });

    // ACCEPTED -> status + eta(null)
    await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${restToken}`,
      },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    });
    // READY -> status + eta(null)
    await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${restToken}`,
      },
      body: JSON.stringify({ status: 'READY' }),
    });

    await reader.waitForCount(5);
    expect(reader.events[1]?.event).toBe('status');
    expect(reader.events[1]?.data.status).toBe('ACCEPTED');
    expect(reader.events[2]?.event).toBe('eta');
    expect(reader.events[3]?.event).toBe('status');
    expect(reader.events[3]?.data.status).toBe('READY');

    // Dispatch & accept -> starts rider location + ETA
    const offer = await dispatchOrder(orderId, {
      pool: testPool,
      redis: testRedis,
      nowMs: () => fakeNowMs,
    });
    expect(offer).not.toBeNull();
    await fetch(`${baseUrl}/api/riders/${RIDER_1}/offers/${offer!.id}/accept`, {
      method: 'POST',
      headers: { authorization: `Bearer ${riderToken}` },
    });

    // Wait for status + location + eta from assignment
    await reader.waitForCount(8);
    const etaBeforeMove = reader.events
      .filter((e) => e.event === 'eta')
      .at(-1)?.data.eta_seconds as number;
    expect(typeof etaBeforeMove).toBe('number');

    // Move rider closer to restaurant -> ETA decreases
    fakeNowMs += 5000;
    await fetch(`${baseUrl}/api/riders/${RIDER_1}/location`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${riderToken}`,
      },
      body: JSON.stringify({ lat: 12.971, lng: 77.594 }),
    });
    await reader.waitForCount(10);
    const etaAfterMove = reader.events
      .filter((e) => e.event === 'eta')
      .at(-1)?.data.eta_seconds as number;
    expect(etaAfterMove).toBeLessThan(etaBeforeMove);

    // Old version event is ignored
    await publishOrderStatus(
      { id: orderId, status: 'PLACED', rider_id: null },
      1,
      testRedis,
    );
    await new Promise((r) => setTimeout(r, 50));
    expect(
      reader.events.filter((e) => e.event === 'status' && e.data.version === 1),
    ).toHaveLength(0);

    // PICKED_UP -> DELIVERED closes stream
    await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${riderToken}`,
      },
      body: JSON.stringify({ status: 'PICKED_UP' }),
    });
    await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${riderToken}`,
      },
      body: JSON.stringify({ status: 'DELIVERED' }),
    });

    await reader.waitForEnd();
    const lastStatus = reader.events
      .filter((e) => e.event === 'status')
      .at(-1)?.data;
    expect(lastStatus?.status).toBe('DELIVERED');
    expect(pubsub.activeChannelCount()).toBe(0);
  });

  it('marks silent rider as stale on heartbeat, reconnect gets current state, and closes on CANCELLED', async () => {
    const orderId = await createPaidOrder('trk-stale');
    await fetch(`${baseUrl}/api/riders/${RIDER_1}/location`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${riderToken}`,
      },
      body: JSON.stringify({ lat: 12.971, lng: 77.594 }),
    });
    await testPool.query(
      `UPDATE orders SET status = 'READY', rider_id = $2, version = 4 WHERE id = $1`,
      [orderId, RIDER_1],
    );
    await testPool.query(`UPDATE riders SET active_load = 1 WHERE user_id = $1`, [
      RIDER_1,
    ]);

    const sseRes = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
      headers: { authorization: `Bearer ${cust1Token}` },
    });
    const reader = new SseReader(sseRes);
    await reader.waitForCount(1);
    expect(reader.events[0]?.data.status).toBe('READY');

    // Advance clock past 60s -> heartbeat emits stale location + null ETA
    fakeNowMs += 61_000;
    await reader.waitForCount(3);
    expect(reader.events[1]).toMatchObject({
      event: 'location',
      data: { stale: true },
    });
    expect(reader.events[2]).toEqual({
      event: 'eta',
      data: { eta_seconds: null },
    });

    // Reconnect gets current snapshot with stale: true and null ETA
    const reconnectRes = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
      headers: { authorization: `Bearer ${cust1Token}` },
    });
    const reconnectReader = new SseReader(reconnectRes);
    await reconnectReader.waitForCount(1);
    expect(reconnectReader.events[0]?.data).toMatchObject({
      status: 'READY',
      version: 4,
      location: { stale: true },
      eta_seconds: null,
    });

    // Cancel closes both open streams
    await fetch(`${baseUrl}/api/orders/${orderId}/status`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${adminToken}`,
      },
      body: JSON.stringify({ status: 'CANCELLED' }),
    });
    await reader.waitForEnd();
    await reconnectReader.waitForEnd();
    expect(pubsub.activeChannelCount()).toBe(0);
  });

  it('closes immediately after snapshot when order is already DELIVERED or CANCELLED', async () => {
    const orderId = await createPaidOrder('trk-done');
    await testPool.query(
      `UPDATE orders SET status = 'DELIVERED', version = 6 WHERE id = $1`,
      [orderId],
    );

    const res = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
      headers: { authorization: `Bearer ${cust1Token}` },
    });
    const reader = new SseReader(res);
    await reader.waitForEnd();
    expect(reader.events).toHaveLength(1);
    expect(reader.events[0]?.data.status).toBe('DELIVERED');
    expect(pubsub.activeChannelCount()).toBe(0);
  });

  it('buffers events arriving while snapshot loads and replays only newer versions', async () => {
    const orderId = await createPaidOrder('trk-buffer');
    let snapshotLoadCount = 0;

    beforeSnapshotHook = async () => {
      snapshotLoadCount += 1;
      // Publish an older version (should be ignored) and a newer version (should be replayed after snapshot)
      await publishOrderStatus(
        { id: orderId, status: 'PLACED', rider_id: null },
        2,
        testRedis,
      );
      await publishOrderStatus(
        { id: orderId, status: 'ACCEPTED', rider_id: null },
        3,
        testRedis,
      );
      await new Promise((r) => setTimeout(r, 30));
    };

    const res = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
      headers: { authorization: `Bearer ${cust1Token}` },
    });
    const reader = new SseReader(res);
    await reader.waitForCount(3);
    expect(snapshotLoadCount).toBe(1);
    expect(reader.events[0]?.event).toBe('snapshot');
    expect(reader.events[0]?.data.version).toBe(2);
    expect(reader.events[1]?.event).toBe('status');
    expect(reader.events[1]?.data).toEqual({
      status: 'ACCEPTED',
      rider_id: null,
      version: 3,
    });
    expect(reader.events[2]?.event).toBe('eta');
    await reader.cancel();
  });

  it('recovers missed status event on heartbeat DB re-read and closes streams cleanly on shutdown', async () => {
    const orderId = await createPaidOrder('trk-recover');
    const res = await fetch(`${baseUrl}/api/orders/${orderId}/track`, {
      headers: { authorization: `Bearer ${cust1Token}` },
    });
    const reader = new SseReader(res);
    await reader.waitForCount(1);

    // Update DB directly without publishing to Redis -> heartbeat recovers it
    await testPool.query(
      `UPDATE orders SET status = 'ACCEPTED', version = 3 WHERE id = $1`,
      [orderId],
    );
    await reader.waitForCount(3);
    expect(reader.events[1]?.data).toMatchObject({
      status: 'ACCEPTED',
      version: 3,
    });

    // closeAllStreams ends open SSE streams immediately
    pubsub.closeAllStreams();
    await reader.waitForEnd();
  });

  it('cleans up listeners if client disconnects while snapshot is still loading', async () => {
    const orderId = await createPaidOrder('trk-early-disc');
    const ac = new AbortController();

    beforeSnapshotHook = async () => {
      ac.abort();
      await new Promise((r) => setTimeout(r, 50));
    };

    await expect(
      fetch(`${baseUrl}/api/orders/${orderId}/track`, {
        headers: { authorization: `Bearer ${cust1Token}` },
        signal: ac.signal,
      }),
    ).rejects.toThrow();

    await new Promise((r) => setTimeout(r, 80));
    expect(pubsub.listenerCount(orderChannel(orderId))).toBe(0);
    expect(pubsub.activeChannelCount()).toBe(0);
  });
});
