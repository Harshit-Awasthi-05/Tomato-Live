import http from 'node:http';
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
import { createApp } from '../../src/app.js';
import { signAccessToken } from '../../src/common/auth.js';
import { getEnv } from '../../src/config/env.js';
import {
  RIDERS_GEO_KEY,
  RIDERS_LASTSEEN_KEY,
} from '../../src/modules/riders/riders.repo.js';
import {
  cleanupStaleRiders,
  findNearestOnlineRiders,
  getRiderLastPosition,
} from '../../src/modules/riders/riders.service.js';

let testRedis: Redis;
let baseUrl = '';
let closeServer: () => Promise<void>;
let fakeNowMs = 1_700_000_000_000;

const RIDER_1 = '30000000-0000-4000-8000-000000000001';
const RIDER_2 = '30000000-0000-4000-8000-000000000002';
const RIDER_3 = '30000000-0000-4000-8000-000000000003';
const CUSTOMER_1 = '10000000-0000-4000-8000-000000000001';

let rider1Token = '';
let rider2Token = '';
let rider3Token = '';
let customerToken = '';

beforeAll(async () => {
  const env = getEnv();
  testRedis = new Redis(env.REDIS_URL, {
    maxRetriesPerRequest: 1,
    connectTimeout: 2000,
    commandTimeout: 2000,
  });

  const app = createApp({
    riders: {
      redis: testRedis,
      nowMs: () => fakeNowMs,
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

  rider1Token = signAccessToken({ id: RIDER_1, role: 'rider' });
  rider2Token = signAccessToken({ id: RIDER_2, role: 'rider' });
  rider3Token = signAccessToken({ id: RIDER_3, role: 'rider' });
  customerToken = signAccessToken({ id: CUSTOMER_1, role: 'customer' });
});

beforeEach(async () => {
  fakeNowMs = 1_700_000_000_000;
  await testRedis.del(RIDERS_GEO_KEY, RIDERS_LASTSEEN_KEY);
});

afterAll(async () => {
  await closeServer();
  await testRedis.quit();
});

async function sendPing(
  riderId: string,
  token: string,
  body: unknown,
): Promise<Response> {
  return fetch(`${baseUrl}/api/riders/${riderId}/location`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify(body),
  });
}

describe('rider locations & offline detection (integration)', () => {
  it('stores lat/lng in the right order, publishes to channel, and returns 204', async () => {
    const sub = testRedis.duplicate();
    const messages: string[] = [];
    await sub.subscribe(`channel:rider:${RIDER_1}`);
    sub.on('message', (_chan, msg) => {
      messages.push(msg);
    });

    try {
      const res = await sendPing(RIDER_1, rider1Token, {
        lat: 12.9716,
        lng: 77.5946,
      });
      expect(res.status).toBe(204);

      const pos = await getRiderLastPosition(RIDER_1, {
        redis: testRedis,
        nowMs: () => fakeNowMs,
      });
      expect(pos).not.toBeNull();
      expect(Math.abs(pos!.lat - 12.9716)).toBeLessThan(1e-4);
      expect(Math.abs(pos!.lng - 77.5946)).toBeLessThan(1e-4);
      expect(pos!.ageMs).toBe(0);
      expect(pos!.stale).toBe(false);

      await new Promise((r) => setTimeout(r, 50));
      expect(messages.length).toBe(1);
      expect(JSON.parse(messages[0]!)).toEqual({
        rider_id: RIDER_1,
        lat: 12.9716,
        lng: 77.5946,
        ts: fakeNowMs,
      });
    } finally {
      await sub.quit();
    }
  });

  it('rejects another rider id and non-rider tokens with 403, and bad coords with 400', async () => {
    expect(
      (await sendPing(RIDER_2, rider1Token, { lat: 12.97, lng: 77.59 })).status,
    ).toBe(403);
    expect(
      (await sendPing(RIDER_1, customerToken, { lat: 12.97, lng: 77.59 })).status,
    ).toBe(403);

    const badBodies = [
      { lat: 85.05112879, lng: 0 },
      { lat: -85.05112879, lng: 0 },
      { lat: 0, lng: 180.1 },
      { lat: 0, lng: -180.1 },
      { lat: '12.97', lng: 77.59 },
      { lat: 12.97 },
    ];
    for (const bad of badBodies) {
      expect((await sendPing(RIDER_1, rider1Token, bad)).status).toBe(400);
    }

    expect(
      (await sendPing('not-a-uuid', rider1Token, { lat: 12.97, lng: 77.59 }))
        .status,
    ).toBe(400);
  });

  it('returns nearest online riders first with their own ids and excludes >5 km', async () => {
    // Restaurant at (12.9716, 77.5946)
    // RIDER_1: ~0.1 km away
    // RIDER_2: ~2.0 km away
    // RIDER_3: ~10 km away (outside 5 km)
    expect(
      (await sendPing(RIDER_1, rider1Token, { lat: 12.9725, lng: 77.5946 })).status,
    ).toBe(204);
    expect(
      (await sendPing(RIDER_2, rider2Token, { lat: 12.9896, lng: 77.5946 })).status,
    ).toBe(204);
    expect(
      (await sendPing(RIDER_3, rider3Token, { lat: 13.0616, lng: 77.5946 })).status,
    ).toBe(204);

    const nearest = await findNearestOnlineRiders(
      { lat: 12.9716, lng: 77.5946 },
      { redis: testRedis, nowMs: () => fakeNowMs },
    );
    expect(nearest.map((r) => r.riderId)).toEqual([RIDER_1, RIDER_2]);
    expect(typeof nearest[0]?.distanceKm).toBe('number');
    expect(nearest[0]!.distanceKm).toBeLessThan(nearest[1]!.distanceKm);
    expect(nearest.some((r) => r.riderId === RIDER_3)).toBe(false);
  });

  it('treats age 60,000 ms as online, 60,001 ms as offline before and after cleanup, and brings rider back on ping', async () => {
    await sendPing(RIDER_1, rider1Token, { lat: 12.9716, lng: 77.5946 });

    // Exactly 60,000 ms -> still online
    fakeNowMs += 60_000;
    const at60k = await findNearestOnlineRiders(
      { lat: 12.9716, lng: 77.5946 },
      { redis: testRedis, nowMs: () => fakeNowMs },
    );
    expect(at60k.map((r) => r.riderId)).toEqual([RIDER_1]);
    expect(
      await cleanupStaleRiders({ redis: testRedis, nowMs: () => fakeNowMs }),
    ).toBe(0);

    // 60,001 ms -> offline even BEFORE cleanup runs
    fakeNowMs += 1;
    const at60kPlus1 = await findNearestOnlineRiders(
      { lat: 12.9716, lng: 77.5946 },
      { redis: testRedis, nowMs: () => fakeNowMs },
    );
    expect(at60kPlus1).toEqual([]);
    const posStale = await getRiderLastPosition(RIDER_1, {
      redis: testRedis,
      nowMs: () => fakeNowMs,
    });
    expect(posStale?.stale).toBe(true);

    // Cleanup removes from both keys
    const removed = await cleanupStaleRiders({
      redis: testRedis,
      nowMs: () => fakeNowMs,
    });
    expect(removed).toBe(1);
    expect(await testRedis.zscore(RIDERS_LASTSEEN_KEY, RIDER_1)).toBeNull();
    expect(await testRedis.zscore(RIDERS_GEO_KEY, RIDER_1)).toBeNull();

    // New ping brings rider online again
    await sendPing(RIDER_1, rider1Token, { lat: 12.9716, lng: 77.5946 });
    const backOnline = await findNearestOnlineRiders(
      { lat: 12.9716, lng: 77.5946 },
      { redis: testRedis, nowMs: () => fakeNowMs },
    );
    expect(backOnline.map((r) => r.riderId)).toEqual([RIDER_1]);
  });

  it('stores 100 concurrent rider pings cleanly', async () => {
    const riders = Array.from({ length: 100 }, (_, i) => {
      const id = `30000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`;
      return {
        id,
        token: signAccessToken({ id, role: 'rider' }),
        lat: 12.9716 + i * 0.0001,
        lng: 77.5946 + i * 0.0001,
      };
    });

    const responses = await Promise.all(
      riders.map((r) =>
        sendPing(r.id, r.token, { lat: r.lat, lng: r.lng }),
      ),
    );
    for (const res of responses) {
      expect(res.status).toBe(204);
    }

    expect(await testRedis.zcard(RIDERS_GEO_KEY)).toBe(100);
    expect(await testRedis.zcard(RIDERS_LASTSEEN_KEY)).toBe(100);
  });

  it('returns 500 in shared error format if Redis fails during a ping', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const deadRedis = new Redis('redis://127.0.0.1:6399', {
      lazyConnect: true,
      maxRetriesPerRequest: 0,
      connectTimeout: 200,
      commandTimeout: 200,
      retryStrategy: () => null,
    });
    deadRedis.on('error', () => {});

    const brokenApp = createApp({
      riders: { redis: deadRedis, nowMs: () => fakeNowMs },
    });
    const brokenServer = http.createServer(brokenApp);
    await new Promise<void>((resolve) => {
      brokenServer.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = brokenServer.address();
    if (addr === null || typeof addr !== 'object') {
      throw new Error('Expected address');
    }

    try {
      const res = await fetch(
        `http://127.0.0.1:${addr.port}/api/riders/${RIDER_1}/location`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${rider1Token}`,
          },
          body: JSON.stringify({ lat: 12.97, lng: 77.59 }),
        },
      );
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({
        error: {
          code: 'INTERNAL_ERROR',
          message: 'Internal server error',
          details: {},
        },
      });
    } finally {
      errSpy.mockRestore();
      brokenServer.closeAllConnections();
      await new Promise<void>((resolve) => brokenServer.close(() => resolve()));
      deadRedis.disconnect();
    }
  });
});
