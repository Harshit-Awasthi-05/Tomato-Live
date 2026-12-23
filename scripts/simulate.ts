import { createHmac } from 'node:crypto';
import { existsSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { Pool } from 'pg';

interface CliConfig {
  baseUrl: string;
  riders: number;
  orders: number;
  durationSec: number;
  drainSec: number;
  seed: number;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const TARGET_URLS = {
  local: 'http://localhost:3000',
  live: 'https://tomato-live-m2ap.onrender.com',
} as const;

type TargetName = keyof typeof TARGET_URLS;

function parseCliConfig(): CliConfig {
  const { values } = parseArgs({
    options: {
      target: { type: 'string' },
      riders: { type: 'string' },
      orders: { type: 'string' },
      duration: { type: 'string' },
      drain: { type: 'string' },
      seed: { type: 'string' },
      preset: { type: 'string' },
    },
  });

  const target = (values.target ?? 'local') as string;
  if (target !== 'local' && target !== 'live') {
    throw new Error(`Invalid --target "${target}": must be "local" or "live"`);
  }

  const isStress = values.preset === 'stress';
  return {
    baseUrl: TARGET_URLS[target as TargetName],
    riders: Number(values.riders ?? '100'),
    orders: Number(values.orders ?? (isStress ? '300' : '200')),
    durationSec: Number(values.duration ?? (isStress ? '120' : '60')),
    drainSec: Number(values.drain ?? '120'),
    seed: Number(values.seed ?? String(Date.now())),
  };
}

function signWebhookBody(rawBody: string, secret: string): string {
  const t = Math.floor(Date.now() / 1000);
  const payload = Buffer.concat([
    Buffer.from(`${t}.`, 'utf8'),
    Buffer.from(rawBody, 'utf8'),
  ]);
  const v1 = createHmac('sha256', secret).update(payload).digest('hex');
  return `t=${t},v1=${v1}`;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(
    sorted.length - 1,
    Math.floor((p / 100) * sorted.length),
  );
  return sorted[idx] ?? 0;
}

interface EvalActors {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

async function main(): Promise<void> {
  if (existsSync('.env')) {
    process.loadEnvFile('.env');
  }

  const secret = process.env.PAYMENT_WEBHOOK_SECRET;
  if (!secret) {
    throw new Error('PAYMENT_WEBHOOK_SECRET is required');
  }

  const cfg = parseCliConfig();
  const rand = mulberry32(cfg.seed);
  console.log(
    `Starting simulation: seed=${cfg.seed} url=${cfg.baseUrl} riders=${cfg.riders} orders=${cfg.orders} duration=${cfg.durationSec}s drain=${cfg.drainSec}s`,
  );

  const failures: string[] = [];
  let unexpected5xx = 0;
  let offersSeen = 0;
  let ignoredTimeouts = 0;
  let lateAcceptsSent = 0;

  async function apiFetch(
    path: string,
    init: RequestInit = {},
  ): Promise<Response> {
    const res = await fetch(`${cfg.baseUrl}${path}`, init);
    if (res.status >= 500) {
      unexpected5xx += 1;
      failures.push(`5xx on ${init.method ?? 'GET'} ${path}: ${res.status}`);
    }
    return res;
  }

  // 1. Create actors
  const actorsRes = await apiFetch('/api/eval/actors', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      riders: cfg.riders,
      restaurants: 10,
      customers: 50,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: 2,
    }),
  });
  if (actorsRes.status !== 200) {
    throw new Error(`POST /api/eval/actors failed: ${actorsRes.status}`);
  }
  const actors = (await actorsRes.json()) as EvalActors;

  const riderCoords = actors.riders.map((r) => ({
    ...r,
    lat: 12.9716 + (rand() - 0.5) * 0.02,
    lng: 77.5946 + (rand() - 0.5) * 0.02,
  }));

  const pingAllRiders = async () => {
    await Promise.all(
      riderCoords.map(async (r) => {
        r.lat += (rand() - 0.5) * 0.001;
        r.lng += (rand() - 0.5) * 0.001;
        await apiFetch(`/api/riders/${encodeURIComponent(r.id)}/location`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${r.token}`,
          },
          body: JSON.stringify({ lat: r.lat, lng: r.lng }),
        });
      }),
    );
  };

  await pingAllRiders();
  let stopped = false;
  const pingInterval = setInterval(() => {
    if (!stopped) {
      void pingAllRiders().catch((err: unknown) => {
        failures.push(
          `Location ping error: ${err instanceof Error ? err.message : String(err)}`,
        );
      });
    }
  }, 5000);

  // Tracking maps
  const readyAtByOrder = new Map<string, number>();
  const firstOfferLatencyMs = new Map<string, number>();
  const acceptedByOrder = new Map<string, string>();
  const createdOrderSet = new Set<string>();
  const deliveredOrders = new Set<string>();
  const riderActiveCount = new Map<string, number>();
  const handledOffers = new Set<string>();
  const lateTimers: NodeJS.Timeout[] = [];
  const deliveryPromises: Promise<void>[] = [];

  // Rider polling loop
  const pollRiders = async () => {
    await Promise.all(
      actors.riders.map(async (rider) => {
        const res = await apiFetch(
          `/api/riders/${encodeURIComponent(rider.id)}/offers`,
          {
            headers: { authorization: `Bearer ${rider.token}` },
          },
        );
        if (res.status !== 200) return;
        const data = (await res.json()) as {
          offers: Array<{ offer_id: string; order_id: string }>;
        };

        for (const offer of data.offers) {
          if (handledOffers.has(offer.offer_id)) {
            continue;
          }
          handledOffers.add(offer.offer_id);
          offersSeen += 1;

          const readyAt = readyAtByOrder.get(offer.order_id);
          if (readyAt !== undefined && !firstOfferLatencyMs.has(offer.order_id)) {
            firstOfferLatencyMs.set(offer.order_id, Date.now() - readyAt);
          }

          // Ignore ~5% of offers so they time out
          if (rand() < 0.05) {
            ignoredTimeouts += 1;
            if (rand() < 0.5) {
              const t = setTimeout(() => {
                lateAcceptsSent += 1;
                void apiFetch(
                  `/api/riders/${encodeURIComponent(rider.id)}/offers/${encodeURIComponent(offer.offer_id)}/accept`,
                  {
                    method: 'POST',
                    headers: { authorization: `Bearer ${rider.token}` },
                  },
                ).then((lateRes) => {
                  if (lateRes.status === 200) {
                    failures.push(
                      `Late accept succeeded for offer ${offer.offer_id}`,
                    );
                  }
                });
              }, 31_000);
              lateTimers.push(t);
            }
            continue;
          }

          const acceptRes = await apiFetch(
            `/api/riders/${encodeURIComponent(rider.id)}/offers/${encodeURIComponent(offer.offer_id)}/accept`,
            {
              method: 'POST',
              headers: { authorization: `Bearer ${rider.token}` },
            },
          );

          if (acceptRes.status !== 200) {
            continue;
          }

          const prevRider = acceptedByOrder.get(offer.order_id);
          if (prevRider && prevRider !== rider.id) {
            failures.push(
              `Order ${offer.order_id} accepted by two riders (${prevRider} and ${rider.id})`,
            );
          }
          if (!prevRider) {
            acceptedByOrder.set(offer.order_id, rider.id);
            const nextLoad = (riderActiveCount.get(rider.id) ?? 0) + 1;
            riderActiveCount.set(rider.id, nextLoad);
            if (nextLoad > rider.capacity) {
              failures.push(
                `Rider ${rider.id} held ${nextLoad} > ${rider.capacity} unfinished orders`,
              );
            }
          }

          // Duplicate accept (~5%)
          if (rand() < 0.05) {
            const dupRes = await apiFetch(
              `/api/riders/${encodeURIComponent(rider.id)}/offers/${encodeURIComponent(offer.offer_id)}/accept`,
              {
                method: 'POST',
                headers: { authorization: `Bearer ${rider.token}` },
              },
            );
            if (dupRes.status !== 200) {
              failures.push(
                `Duplicate accept failed with ${dupRes.status} for ${offer.offer_id}`,
              );
            }
          }

          const deliveryTask = (async () => {
            await new Promise((r) => setTimeout(r, 300));
            const pickRes = await apiFetch(
              `/api/orders/${encodeURIComponent(offer.order_id)}/status`,
              {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  authorization: `Bearer ${rider.token}`,
                },
                body: JSON.stringify({ status: 'PICKED_UP' }),
              },
            );
            if (pickRes.status !== 200) {
              failures.push(
                `PICKED_UP failed (${pickRes.status}) for ${offer.order_id}`,
              );
              return;
            }

            await new Promise((r) => setTimeout(r, 300));
            // Free rider's local slot when DELIVERED is sent to avoid false capacity failures.
            riderActiveCount.set(
              rider.id,
              Math.max(0, (riderActiveCount.get(rider.id) ?? 1) - 1),
            );
            const delivRes = await apiFetch(
              `/api/orders/${encodeURIComponent(offer.order_id)}/status`,
              {
                method: 'POST',
                headers: {
                  'content-type': 'application/json',
                  authorization: `Bearer ${rider.token}`,
                },
                body: JSON.stringify({ status: 'DELIVERED' }),
              },
            );
            if (delivRes.status === 200) {
              if (createdOrderSet.has(offer.order_id)) {
                deliveredOrders.add(offer.order_id);
              }
            } else {
              failures.push(
                `DELIVERED failed (${delivRes.status}) for ${offer.order_id}`,
              );
            }
          })();
          deliveryPromises.push(deliveryTask);
        }
      }),
    );
  };

  let polling = false;
  const pollInterval = setInterval(() => {
    if (!stopped && !polling) {
      polling = true;
      void pollRiders()
        .catch((err: unknown) => {
          failures.push(
            `Poll error: ${err instanceof Error ? err.message : String(err)}`,
          );
        })
        .finally(() => {
          polling = false;
        });
    }
  }, 800);

  // 2. Create orders across duration
  const createdOrderIds: string[] = [];
  const intervalMs = Math.max(10, Math.floor((cfg.durationSec * 1000) / cfg.orders));
  const orderPromises: Promise<void>[] = [];

  for (let i = 0; i < cfg.orders; i++) {
    const promise = (async () => {
      await new Promise((r) => setTimeout(r, i * intervalMs));
      const cust = actors.customers[i % actors.customers.length]!;
      const rest = actors.restaurants[i % actors.restaurants.length]!;
      const idemKey = `sim-${cfg.seed}-${i}`;
      const bodyStr = JSON.stringify({
        restaurant_id: rest.id,
        items: [{ name: 'Meal', qty: 1, price: 200 }],
      });

      const createRes = await apiFetch('/api/orders', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${cust.token}`,
          'idempotency-key': idemKey,
        },
        body: bodyStr,
      });
      if (createRes.status !== 201) {
        failures.push(`Create order ${i} failed: ${createRes.status}`);
        return;
      }
      const order = (await createRes.json()) as { id: string; total: number };
      createdOrderIds.push(order.id);
      createdOrderSet.add(order.id);

      // Replay ~5% of order requests
      if (rand() < 0.05) {
        const replayRes = await apiFetch('/api/orders', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${cust.token}`,
            'idempotency-key': idemKey,
          },
          body: bodyStr,
        });
        const replayOrder = (await replayRes.json()) as { id: string };
        if (replayRes.status !== 201 || replayOrder.id !== order.id) {
          failures.push(`Order replay mismatch for ${order.id}`);
        }
      }

      // Payment webhook
      const webhookBody = JSON.stringify({
        id: `sim-evt-${cfg.seed}-${i}`,
        type: 'payment.succeeded',
        data: { order_id: order.id, amount: order.total },
      });
      const payRes = await apiFetch('/api/payments/webhook', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-signature': signWebhookBody(webhookBody, secret),
        },
        body: webhookBody,
      });
      if (payRes.status !== 200) {
        failures.push(`Webhook failed (${payRes.status}) for ${order.id}`);
        return;
      }

      // Replay ~5% of webhooks
      if (rand() < 0.05) {
        const replayPay = await apiFetch('/api/payments/webhook', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-signature': signWebhookBody(webhookBody, secret),
          },
          body: webhookBody,
        });
        if (replayPay.status !== 200) {
          failures.push(`Webhook replay failed (${replayPay.status}) for ${order.id}`);
        }
      }

      // ACCEPTED -> READY
      const accRes = await apiFetch(
        `/api/orders/${encodeURIComponent(order.id)}/status`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${rest.token}`,
          },
          body: JSON.stringify({ status: 'ACCEPTED' }),
        },
      );
      if (accRes.status !== 200) {
        failures.push(`ACCEPTED failed (${accRes.status}) for ${order.id}`);
        return;
      }

      readyAtByOrder.set(order.id, Date.now());
      const readyRes = await apiFetch(
        `/api/orders/${encodeURIComponent(order.id)}/status`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${rest.token}`,
          },
          body: JSON.stringify({ status: 'READY' }),
        },
      );
      if (readyRes.status !== 200) {
        failures.push(`READY failed (${readyRes.status}) for ${order.id}`);
      }
    })();
    orderPromises.push(promise);
  }

  await Promise.all(orderPromises);

  // 3. Drain period
  const countDeliveredInRun = () =>
    createdOrderIds.filter((id) => deliveredOrders.has(id)).length;
  const drainDeadline = Date.now() + cfg.drainSec * 1000;
  while (
    countDeliveredInRun() < createdOrderIds.length &&
    Date.now() < drainDeadline
  ) {
    await new Promise((r) => setTimeout(r, 1000));
  }

  stopped = true;
  clearInterval(pingInterval);
  clearInterval(pollInterval);
  for (const t of lateTimers) {
    clearTimeout(t);
  }
  await Promise.allSettled(deliveryPromises);

  const undelivered = createdOrderIds.filter((id) => !deliveredOrders.has(id));
  if (undelivered.length > 0) {
    console.error('Undelivered order IDs:', undelivered);
    failures.push(
      `${undelivered.length} orders still not DELIVERED after ${cfg.drainSec}s drain: ${undelivered.join(', ')}`,
    );
  }

  // 4. Local SQL invariant checks if DATABASE_URL is present
  const dbUrl = process.env.DATABASE_URL;
  if (!dbUrl) {
    console.log('SQL invariant checks skipped (DATABASE_URL not set).');
  } else {
    const pool = new Pool({ connectionString: dbUrl, max: 2 });
    try {
      const overCap = await pool.query<{ c: number }>(
        'SELECT count(*)::int AS c FROM riders WHERE active_load < 0 OR active_load > capacity',
      );
      if ((overCap.rows[0]?.c ?? 0) > 0) {
        failures.push(`SQL: ${overCap.rows[0]?.c} riders out of capacity bounds`);
      }

      const loadMismatch = await pool.query<{ c: number }>(
        `SELECT count(*)::int AS c FROM riders r
         WHERE r.active_load <> (
           SELECT count(*) FROM orders o
           WHERE o.rider_id = r.user_id AND o.status IN ('READY', 'PICKED_UP')
         )`,
      );
      if ((loadMismatch.rows[0]?.c ?? 0) > 0) {
        failures.push(`SQL: ${loadMismatch.rows[0]?.c} riders with active_load mismatch`);
      }

      const doubleAccepted = await pool.query<{ c: number }>(
        `SELECT count(*)::int AS c FROM (
           SELECT order_id FROM offers
           WHERE status = 'ACCEPTED'
           GROUP BY order_id
           HAVING count(*) > 1
         ) t`,
      );
      if ((doubleAccepted.rows[0]?.c ?? 0) > 0) {
        failures.push(
          `SQL: ${doubleAccepted.rows[0]?.c} orders with >1 ACCEPTED offer`,
        );
      }
    } finally {
      await pool.end();
    }
  }

  const latencies = Array.from(firstOfferLatencyMs.values()).sort(
    (a, b) => a - b,
  );
  const p50 = percentile(latencies, 50);
  const p95 = percentile(latencies, 95);

  console.log('--- Simulation Report ---');
  console.log(`Seed: ${cfg.seed}`);
  console.log(`Orders created: ${createdOrderIds.length}, delivered: ${countDeliveredInRun()}`);
  console.log(`Offers seen: ${offersSeen}, ignored/timeouts: ${ignoredTimeouts}, late accepts: ${lateAcceptsSent}`);
  console.log(`5xx errors: ${unexpected5xx}, total failures: ${failures.length}`);
  console.log(`READY -> first offer latency: p50=${p50}ms, p95=${p95}ms`);

  if (failures.length > 0) {
    console.error('Failures:', failures.slice(0, 10));
    process.exit(1);
  }
}

main().catch((err: unknown) => {
  console.error(
    'Simulator failed:',
    err instanceof Error ? err.message : String(err),
  );
  process.exit(1);
});
