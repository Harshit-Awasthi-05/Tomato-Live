import { createHmac } from 'node:crypto';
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

const TEST_DB_NAME = 'tomato_live_test';
const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

function buildDbUrl(baseUrl: string, dbName: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  return url.toString();
}

function signWebhook(rawBody: string | Buffer, t: number, secret = WEBHOOK_SECRET): string {
  const buf = typeof rawBody === 'string' ? Buffer.from(rawBody, 'utf8') : rawBody;
  const payload = Buffer.concat([Buffer.from(`${t}.`, 'utf8'), buf]);
  const v1 = createHmac('sha256', secret).update(payload).digest('hex');
  return `t=${t},v1=${v1}`;
}

let testPool: Pool;
let baseUrl = '';
let closeServer: () => Promise<void>;
const paymentHookSpy = vi.fn<(order: { id: string; payment_status: string }) => void>();

const CUSTOMER_ID = '10000000-0000-4000-8000-000000000001';
const RESTAURANT_ID = '20000000-0000-4000-8000-000000000001';
let customerToken = '';
let restaurantToken = '';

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
    orders: { pool: testPool },
    payments: {
      pool: testPool,
      secret: WEBHOOK_SECRET,
      onOrderPaymentUpdated: paymentHookSpy,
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

  customerToken = signAccessToken({ id: CUSTOMER_ID, role: 'customer' });
  restaurantToken = signAccessToken({ id: RESTAURANT_ID, role: 'restaurant' });
});

beforeEach(async () => {
  await testPool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(testPool);
  paymentHookSpy.mockReset();

  await testPool.query(
    `INSERT INTO users (id, role, name) VALUES
      ($1, 'customer', 'Cust 1'),
      ($2, 'restaurant', 'Rest 1')`,
    [CUSTOMER_ID, RESTAURANT_ID],
  );
  await testPool.query(
    'INSERT INTO customers (user_id, lat, lng) VALUES ($1, 12.97, 77.59)',
    [CUSTOMER_ID],
  );
  await testPool.query(
    'INSERT INTO restaurants (user_id, lat, lng) VALUES ($1, 12.97, 77.59)',
    [RESTAURANT_ID],
  );
});

afterAll(async () => {
  await closeServer();
  await testPool.end();
});

async function createOrder(key = `ord-${Date.now()}-${Math.random()}`): Promise<{
  id: string;
  total: number;
}> {
  const res = await fetch(`${baseUrl}/api/orders`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${customerToken}`,
      'idempotency-key': key,
    },
    body: JSON.stringify({
      restaurant_id: RESTAURANT_ID,
      items: [{ name: 'Idli', qty: 2, price: 75 }],
    }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as { id: string; total: number };
}

describe('POST /api/payments/webhook (integration)', () => {
  it('marks order PAID on valid webhook (even with unusual spacing), allowing restaurant to accept', async () => {
    const order = await createOrder('pay-1');
    const rawBody = `{\n  "id" : "evt_valid_1" ,\n  "type": "payment.succeeded",\n  "data": { "order_id": "${order.id}", "amount": ${order.total} }\n}`;
    const now = Math.floor(Date.now() / 1000);

    const res = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-signature': signWebhook(rawBody, now),
      },
      body: rawBody,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ received: true });
    expect(paymentHookSpy).toHaveBeenCalledTimes(1);

    const acceptRes = await fetch(`${baseUrl}/api/orders/${order.id}/status`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${restaurantToken}`,
      },
      body: JSON.stringify({ status: 'ACCEPTED' }),
    });
    expect(acceptRes.status).toBe(200);
  });

  it('rejects wrong secret, changed body, missing/malformed header, missing body, old/future timestamp, and oversized body', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const order = await createOrder('pay-bad');
      const now = Math.floor(Date.now() / 1000);
      const rawBody = JSON.stringify({
        id: 'evt_bad',
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: order.total },
      });

      // Wrong secret
      expect(
        (
          await fetch(`${baseUrl}/api/payments/webhook`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-signature': signWebhook(rawBody, now, 'wrong_secret'),
            },
            body: rawBody,
          })
        ).status,
      ).toBe(400);

      // Changed body
      expect(
        (
          await fetch(`${baseUrl}/api/payments/webhook`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'x-signature': signWebhook(rawBody, now),
            },
            body: rawBody.replace(String(order.total), '1'),
          })
        ).status,
      ).toBe(400);

      // Missing header & malformed header & missing body
      expect(
        (
          await fetch(`${baseUrl}/api/payments/webhook`, {
            method: 'POST',
            body: rawBody,
          })
        ).status,
      ).toBe(400);

      expect(
        (
          await fetch(`${baseUrl}/api/payments/webhook`, {
            method: 'POST',
            headers: { 'x-signature': 'garbage' },
            body: rawBody,
          })
        ).status,
      ).toBe(400);

      expect(
        (
          await fetch(`${baseUrl}/api/payments/webhook`, {
            method: 'POST',
            headers: { 'x-signature': signWebhook('', now) },
          })
        ).status,
      ).toBe(400);

      // Old and future timestamps (use 305s so test execution time cannot cross the 300s boundary)
      expect(
        (
          await fetch(`${baseUrl}/api/payments/webhook`, {
            method: 'POST',
            headers: { 'x-signature': signWebhook(rawBody, now - 305) },
            body: rawBody,
          })
        ).status,
      ).toBe(400);

      expect(
        (
          await fetch(`${baseUrl}/api/payments/webhook`, {
            method: 'POST',
            headers: { 'x-signature': signWebhook(rawBody, now + 305) },
            body: rawBody,
          })
        ).status,
      ).toBe(400);

      // Oversized body -> 413 shared error format
      const oversized = 'x'.repeat(120 * 1024);
      const bigRes = await fetch(`${baseUrl}/api/payments/webhook`, {
        method: 'POST',
        headers: { 'x-signature': signWebhook(oversized, now) },
        body: oversized,
      });
      expect(bigRes.status).toBe(413);
      const bigJson = (await bigRes.json()) as { error: { code: string } };
      expect(bigJson.error.code).toBe('PAYLOAD_TOO_LARGE');

      // Other type -> 400
      const wrongType = JSON.stringify({
        id: 'evt_type',
        type: 'payment.failed',
        data: { order_id: order.id, amount: order.total },
      });
      expect(
        (
          await fetch(`${baseUrl}/api/payments/webhook`, {
            method: 'POST',
            headers: { 'x-signature': signWebhook(wrongType, now) },
            body: wrongType,
          })
        ).status,
      ).toBe(400);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('rolls back on 422 wrong amount so a retry with the same event id and right amount succeeds', async () => {
    const order = await createOrder('pay-retry');
    const now = Math.floor(Date.now() / 1000);

    const wrongBody = JSON.stringify({
      id: 'evt_retry_1',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total + 1 },
    });
    const wrongRes = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'x-signature': signWebhook(wrongBody, now) },
      body: wrongBody,
    });
    expect(wrongRes.status).toBe(422);

    const rightBody = JSON.stringify({
      id: 'evt_retry_1',
      type: 'payment.succeeded',
      data: { order_id: order.id, amount: order.total },
    });
    const rightRes = await fetch(`${baseUrl}/api/payments/webhook`, {
      method: 'POST',
      headers: { 'x-signature': signWebhook(rightBody, now) },
      body: rightBody,
    });
    expect(rightRes.status).toBe(200);
  });

  it('handles unknown order (404), cancelled order (REFUND_REQUIRED), and two event ids for one order', async () => {
    const now = Math.floor(Date.now() / 1000);
    const unknownBody = JSON.stringify({
      id: 'evt_unknown',
      type: 'payment.succeeded',
      data: { order_id: '99999999-9999-4999-8999-999999999999', amount: 100 },
    });
    expect(
      (
        await fetch(`${baseUrl}/api/payments/webhook`, {
          method: 'POST',
          headers: { 'x-signature': signWebhook(unknownBody, now) },
          body: unknownBody,
        })
      ).status,
    ).toBe(404);

    // Cancelled order -> REFUND_REQUIRED
    const cancelledOrder = await createOrder('pay-cancelled');
    await testPool.query(
      `UPDATE orders SET status = 'CANCELLED' WHERE id = $1`,
      [cancelledOrder.id],
    );
    const cancelPayBody = JSON.stringify({
      id: 'evt_cancel_pay',
      type: 'payment.succeeded',
      data: { order_id: cancelledOrder.id, amount: cancelledOrder.total },
    });
    expect(
      (
        await fetch(`${baseUrl}/api/payments/webhook`, {
          method: 'POST',
          headers: { 'x-signature': signWebhook(cancelPayBody, now) },
          body: cancelPayBody,
        })
      ).status,
    ).toBe(200);
    const row = await testPool.query<{ payment_status: string }>(
      'SELECT payment_status FROM orders WHERE id = $1',
      [cancelledOrder.id],
    );
    expect(row.rows[0]?.payment_status).toBe('REFUND_REQUIRED');

    // Two different event ids for one order -> second changes nothing (version stays 2)
    const order = await createOrder('pay-two-events');
    for (const evtId of ['evt_a', 'evt_b']) {
      const body = JSON.stringify({
        id: evtId,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: order.total },
      });
      expect(
        (
          await fetch(`${baseUrl}/api/payments/webhook`, {
            method: 'POST',
            headers: { 'x-signature': signWebhook(body, now) },
            body: body,
          })
        ).status,
      ).toBe(200);
    }
    const orderAfter = await testPool.query<{ version: number }>(
      'SELECT version FROM orders WHERE id = $1',
      [order.id],
    );
    expect(orderAfter.rows[0]?.version).toBe(2);
  });

  it('processes 10 parallel identical events once (20 iterations)', async () => {
    const now = Math.floor(Date.now() / 1000);
    for (let i = 0; i < 20; i++) {
      const order = await createOrder(`par-pay-${i}`);
      const body = JSON.stringify({
        id: `evt_par_${i}`,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: order.total },
      });
      const sig = signWebhook(body, now);

      const responses = await Promise.all(
        Array.from({ length: 10 }, () =>
          fetch(`${baseUrl}/api/payments/webhook`, {
            method: 'POST',
            headers: { 'x-signature': sig },
            body,
          }),
        ),
      );
      for (const r of responses) {
        expect(r.status).toBe(200);
      }

      const row = await testPool.query<{ version: number; payment_status: string }>(
        'SELECT version, payment_status FROM orders WHERE id = $1',
        [order.id],
      );
      expect(row.rows[0]).toEqual({ version: 2, payment_status: 'PAID' });
    }
    expect(paymentHookSpy).toHaveBeenCalledTimes(20);
  });

  it('keeps JSON parsing working normally on /api/auth/login and /api/orders', async () => {
    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'missing@example.com', password: 'pw' }),
    });
    expect(loginRes.status).toBe(401);

    const order = await createOrder('json-still-works');
    expect(order.total).toBe(150);
  });
});
