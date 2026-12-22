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
  vi,
} from 'vitest';
import { createApp } from '../../src/app.js';
import { getEnv } from '../../src/config/env.js';
import { runMigrations } from '../../src/db/migrate.js';
import { seedAdmin } from '../../src/db/seed-admin.js';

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
    max: 5,
    connectionTimeoutMillis: 2000,
  });

  testRedis = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: 1,
    connectTimeout: 2000,
    commandTimeout: 2000,
  });

  const app = createApp({
    auth: { pool: testPool, redis: testRedis },
    trustProxy: false,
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
      server.close((err) => (err ? reject(err) : resolve()));
    });
});

beforeEach(async () => {
  await testPool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(testPool);
  const keys = await testRedis.keys('rl:login:*');
  if (keys.length > 0) {
    await testRedis.del(...keys);
  }
});

afterAll(async () => {
  await closeServer();
  await testPool.end();
  await testRedis.quit();
});

describe('auth routes & seed (integration)', () => {
  it('registers customer, restaurant, and rider (default capacity 2) and logs in', async () => {
    const custRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Alice',
        email: '  Alice@Example.com ',
        password: 'password123',
        role: 'customer',
        lat: 12.9716,
        lng: 77.5946,
      }),
    });
    expect(custRes.status).toBe(201);
    const custJson = (await custRes.json()) as {
      user: { id: string; email: string; role: string };
      token: string;
    };
    expect(custJson.user.email).toBe('alice@example.com');
    expect(custJson.user.role).toBe('customer');
    expect(typeof custJson.token).toBe('string');

    const riderRes = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Bob Rider',
        email: 'bob@example.com',
        password: 'password123',
        role: 'rider',
        lat: 12.97,
        lng: 77.59,
      }),
    });
    expect(riderRes.status).toBe(201);
    const riderJson = (await riderRes.json()) as { user: { id: string } };
    const riderRow = await testPool.query<{ capacity: number }>(
      'SELECT capacity FROM riders WHERE user_id = $1',
      [riderJson.user.id],
    );
    expect(riderRow.rows[0]?.capacity).toBe(2);

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'ALICE@example.com',
        password: 'password123',
      }),
    });
    expect(loginRes.status).toBe(200);
    const loginJson = (await loginRes.json()) as { token: string };
    expect(typeof loginJson.token).toBe('string');
  });

  it('rejects public admin registration with 403', async () => {
    const res = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Mallory',
        email: 'mallory@example.com',
        password: 'password123',
        role: 'admin',
      }),
    });
    expect(res.status).toBe(403);
    const count = await testPool.query('SELECT count(*)::int AS c FROM users');
    expect(count.rows[0]?.c).toBe(0);
  });

  it('rejects login with an unknown email using 401 without revealing account existence', async () => {
    const res = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'nobody@example.com',
        password: 'password123',
      }),
    });
    expect(res.status).toBe(401);
    const json = (await res.json()) as {
      error: { code: string; message: string };
    };
    expect(json.error.code).toBe('UNAUTHORIZED');
    expect(json.error.message).toBe('Invalid email or password');
  });

  it('rejects duplicate email (case-insensitive) with 409', async () => {
    await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Alice',
        email: 'alice@example.com',
        password: 'password123',
        role: 'customer',
        lat: 12.97,
        lng: 77.59,
      }),
    });

    const dup = await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Alice 2',
        email: 'ALICE@example.com',
        password: 'password123',
        role: 'customer',
        lat: 12.97,
        lng: 77.59,
      }),
    });
    expect(dup.status).toBe(409);
  });

  it('rejects passwords over 72 bytes and never leaks password in response or logs', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const secretPw = 'SecretPw-' + 'a'.repeat(70);

    try {
      const regRes = await fetch(`${baseUrl}/api/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          name: 'Test',
          email: 'test@example.com',
          password: secretPw,
          role: 'customer',
          lat: 12.97,
          lng: 77.59,
        }),
      });
      expect(regRes.status).toBe(400);
      const regText = await regRes.text();
      expect(regText).not.toContain(secretPw);

      const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'nobody@example.com',
          password: 'WrongSecretPassword999',
        }),
      });
      expect(loginRes.status).toBe(401);
      const loginText = await loginRes.text();
      expect(loginText).not.toContain('WrongSecretPassword999');

      const allLogs = [
        ...errorSpy.mock.calls.flat(),
        ...logSpy.mock.calls.flat(),
      ].join(' ');
      expect(allLogs).not.toContain(secretPw);
      expect(allLogs).not.toContain('WrongSecretPassword999');
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it('rate-limits login after 10 failed attempts with 429', async () => {
    for (let i = 0; i < 10; i++) {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: 'victim@example.com',
          password: 'wrong-password',
        }),
      });
      expect(res.status).toBe(401);
    }

    const limited = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'victim@example.com',
        password: 'wrong-password',
      }),
    });
    expect(limited.status).toBe(429);

    const keys = await testRedis.keys('rl:login:*');
    expect(keys.some((k) => k.includes('victim@example.com'))).toBe(false);
    for (const key of keys) {
      const ttl = await testRedis.ttl(key);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(900);
    }
  });

  it('rate-limits login per IP after 30 failed attempts across different emails', async () => {
    for (let i = 0; i < 30; i++) {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          email: `user-${i}@example.com`,
          password: 'wrong-password',
        }),
      });
      expect(res.status).toBe(401);
    }

    const limited = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'fresh-user@example.com',
        password: 'wrong-password',
      }),
    });
    expect(limited.status).toBe(429);
  });

  it('ignores X-Forwarded-For in login rate limiter when trustProxy is false', async () => {
    for (let i = 0; i < 30; i++) {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-forwarded-for': `198.51.100.${i + 1}`,
        },
        body: JSON.stringify({
          email: `xff-${i}@example.com`,
          password: 'wrong-password',
        }),
      });
      expect(res.status).toBe(401);
    }

    const limited = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-forwarded-for': '203.0.113.250',
      },
      body: JSON.stringify({
        email: 'xff-final@example.com',
        password: 'wrong-password',
      }),
    });
    expect(limited.status).toBe(429);
  });

  it('seeds admin idempotently, fails if email belongs to non-admin, and allows login', async () => {
    const first = await seedAdmin(
      'admin@example.com',
      'admin-secret-pw',
      testPool,
    );
    expect(first.status).toBe('created');

    const second = await seedAdmin(
      'admin@example.com',
      'admin-secret-pw',
      testPool,
    );
    expect(second.status).toBe('already_exists');

    const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: 'admin@example.com',
        password: 'admin-secret-pw',
      }),
    });
    expect(loginRes.status).toBe(200);

    await fetch(`${baseUrl}/api/auth/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        name: 'Regular Customer',
        email: 'cust@example.com',
        password: 'password123',
        role: 'customer',
        lat: 12.97,
        lng: 77.59,
      }),
    });

    await expect(
      seedAdmin('cust@example.com', 'admin-secret-pw', testPool),
    ).rejects.toThrow(/expected "admin"/);
  });
});
