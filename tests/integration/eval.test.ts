import http from 'node:http';
import express from 'express';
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
import { requireAuth, requireRole } from '../../src/common/auth.js';
import { errorHandler } from '../../src/common/errors.js';
import { getEnv } from '../../src/config/env.js';
import { runMigrations } from '../../src/db/migrate.js';
import { createEvalActors } from '../../src/modules/eval/eval.service.js';

const TEST_DB_NAME = 'tomato_live_test';

function buildDbUrl(baseUrl: string, dbName: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/${dbName}`;
  return url.toString();
}

function haversineMeters(
  a: { lat: number; lng: number },
  b: { lat: number; lng: number },
): number {
  const R = 6_371_000;
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(h));
}

async function startAppServer(app: ReturnType<typeof createApp>): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (addr === null || typeof addr !== 'object') {
    throw new Error('Expected address');
  }
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

let testPool: Pool;
let enabledUrl = '';
let closeEnabled: () => Promise<void>;
let disabledUrl = '';
let closeDisabled: () => Promise<void>;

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

  const wrapperApp = express();
  wrapperApp.get(
    '/test-role/rider',
    requireAuth,
    requireRole('rider'),
    (req, res) => {
      res.status(200).json({ user: req.user });
    },
  );
  wrapperApp.use(
    createApp({
      eval: { pool: testPool },
      evalHooksEnabled: true,
    }),
  );
  wrapperApp.use(errorHandler);

  const startedEnabled = await startAppServer(wrapperApp);
  enabledUrl = startedEnabled.baseUrl;
  closeEnabled = startedEnabled.close;

  const disabledApp = createApp({
    eval: { pool: testPool },
    evalHooksEnabled: false,
  });
  const startedDisabled = await startAppServer(disabledApp);
  disabledUrl = startedDisabled.baseUrl;
  closeDisabled = startedDisabled.close;
});

beforeEach(async () => {
  await testPool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
  await runMigrations(testPool);
});

afterAll(async () => {
  await closeEnabled();
  await closeDisabled();
  await testPool.end();
});

describe('POST /api/eval/actors (integration)', () => {
  it('returns 404 when EVAL_HOOKS_ENABLED is false', async () => {
    const res = await fetch(`${disabledUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        riders: 1,
        restaurants: 1,
        customers: 1,
        near: { lat: 12.9716, lng: 77.5946 },
      }),
    });
    expect(res.status).toBe(404);
  });

  it('creates actors with exact SPEC shape, haversine <= 1km, default capacity 2, and working role tokens', async () => {
    const near = { lat: 12.9716, lng: 77.5946 };
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      const res = await fetch(`${enabledUrl}/api/eval/actors`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          riders: 2,
          restaurants: 3,
          customers: 4,
          near,
          extra_ignored_field: 'ok',
        }),
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        riders: Array<{ id: string; token: string; capacity: number }>;
        restaurants: Array<{ id: string; token: string }>;
        customers: Array<{ id: string; token: string }>;
      };

      expect(Object.keys(body).sort()).toEqual([
        'customers',
        'restaurants',
        'riders',
      ]);
      expect(body.riders).toHaveLength(2);
      expect(body.restaurants).toHaveLength(3);
      expect(body.customers).toHaveLength(4);

      for (const r of body.riders) {
        expect(Object.keys(r).sort()).toEqual(['capacity', 'id', 'token']);
        expect(r.capacity).toBe(2);
      }
      for (const rest of body.restaurants) {
        expect(Object.keys(rest).sort()).toEqual(['id', 'token']);
      }
      for (const cust of body.customers) {
        expect(Object.keys(cust).sort()).toEqual(['id', 'token']);
      }

      const dbUsers = await testPool.query<{
        name: string;
        email: string | null;
        password_hash: string | null;
      }>('SELECT name, email, password_hash FROM users');
      expect(dbUsers.rows).toHaveLength(9);
      for (const u of dbUsers.rows) {
        expect(u.email).toBeNull();
        expect(u.password_hash).toBeNull();
        expect(u.name).toMatch(/^eval-(rider|restaurant|customer)-\d+$/);
      }

      const restCoords = await testPool.query<{ lat: number; lng: number }>(
        'SELECT lat, lng FROM restaurants',
      );
      const custCoords = await testPool.query<{ lat: number; lng: number }>(
        'SELECT lat, lng FROM customers',
      );
      for (const pt of [...restCoords.rows, ...custCoords.rows]) {
        expect(haversineMeters(near, pt)).toBeLessThanOrEqual(1010);
      }

      // Rider token passes rider role check; customer token fails rider role check with 403.
      const riderOk = await fetch(`${enabledUrl}/test-role/rider`, {
        headers: { authorization: `Bearer ${body.riders[0]?.token}` },
      });
      expect(riderOk.status).toBe(200);

      const custDenied = await fetch(`${enabledUrl}/test-role/rider`, {
        headers: { authorization: `Bearer ${body.customers[0]?.token}` },
      });
      expect(custDenied.status).toBe(403);

      const allLogs = [
        ...logSpy.mock.calls.flat(),
        ...errSpy.mock.calls.flat(),
      ].join(' ');
      expect(allLogs).not.toContain(body.riders[0]?.token ?? 'never');
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
  });

  it('returns empty arrays for an all-zero request', async () => {
    const res = await fetch(`${enabledUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        riders: 0,
        restaurants: 0,
        customers: 0,
        near: { lat: 12.97, lng: 77.59 },
      }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      riders: [],
      restaurants: [],
      customers: [],
    });
  });

  it('rejects out-of-range counts and rider_capacity with 400', async () => {
    const overRiders = await fetch(`${enabledUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        riders: 1001,
        near: { lat: 12.97, lng: 77.59 },
      }),
    });
    expect(overRiders.status).toBe(400);

    const badCap = await fetch(`${enabledUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        riders: 1,
        rider_capacity: 21,
        near: { lat: 12.97, lng: 77.59 },
      }),
    });
    expect(badCap.status).toBe(400);
  });

  it('handles 1000 riders, 100 restaurants, and 1000 customers quickly', async () => {
    const start = Date.now();
    const res = await fetch(`${enabledUrl}/api/eval/actors`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        riders: 1000,
        restaurants: 100,
        customers: 1000,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 3,
      }),
    });
    const elapsedMs = Date.now() - start;
    expect(res.status).toBe(200);
    expect(elapsedMs).toBeLessThan(5000);

    const counts = await testPool.query<{ c: number }>(
      'SELECT count(*)::int AS c FROM users',
    );
    expect(counts.rows[0]?.c).toBe(2100);
  });

  it('rolls back all inserted users if a failure occurs midway', async () => {
    await expect(
      createEvalActors(
        {
          riders: 5,
          restaurants: 2,
          customers: 3,
          near: { lat: 12.97, lng: 77.59 },
          rider_capacity: 2,
        },
        testPool,
        async () => {
          throw new Error('simulated midway failure');
        },
      ),
    ).rejects.toThrow('simulated midway failure');

    const counts = await testPool.query<{ c: number }>(
      'SELECT count(*)::int AS c FROM users',
    );
    expect(counts.rows[0]?.c).toBe(0);
  });
});
