import type { Request, Response } from 'express';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import type { AuthUser } from '../../common/auth.js';
import { AppError, ERROR_CODES } from '../../common/errors.js';
import { pool as defaultPool } from '../../db/pg.js';
import { redis as defaultRedis } from '../../db/redis.js';
import type { OrderStatus } from '../orders/orders.state-machine.js';
import { riderChannel } from '../riders/riders.repo.js';
import { getRiderLastPosition } from '../riders/riders.service.js';
import { calculateEtaSeconds, type Coordinates } from './eta.js';
import { orderChannel, TrackingPubSub } from './tracking.pubsub.js';
import { findOrderTrackingSnapshot } from './tracking.repo.js';

const DEFAULT_HEARTBEAT_MS = 15_000;

export interface TrackingDeps {
  pool?: Pool;
  redis?: Redis;
  pubsub?: TrackingPubSub;
  nowMs?: () => number;
  heartbeatIntervalMs?: number;
  // Test hook to pause between subscribing and loading the DB snapshot.
  beforeSnapshotLoad?: () => Promise<void>;
}

const sharedPubSub = new TrackingPubSub();

export function getSharedTrackingPubSub(): TrackingPubSub {
  return sharedPubSub;
}

function writeSseEvent(res: Response, event: string, data: unknown): void {
  if (!res.writableEnded) {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  }
}

interface OrderStatusPayload {
  status: OrderStatus;
  rider_id: string | null;
  version: number;
}

interface RiderLocationPayload {
  lat: number;
  lng: number;
  ts: number;
}

function parseOrderStatusPayload(raw: string): OrderStatusPayload | null {
  try {
    const parsed = JSON.parse(raw) as Partial<OrderStatusPayload>;
    if (
      typeof parsed.status === 'string' &&
      typeof parsed.version === 'number' &&
      (parsed.rider_id === null || typeof parsed.rider_id === 'string')
    ) {
      return parsed as OrderStatusPayload;
    }
    return null;
  } catch {
    return null;
  }
}

function parseRiderLocationPayload(raw: string): RiderLocationPayload | null {
  try {
    const parsed = JSON.parse(raw) as Partial<RiderLocationPayload>;
    if (
      typeof parsed.lat === 'number' &&
      typeof parsed.lng === 'number' &&
      typeof parsed.ts === 'number'
    ) {
      return parsed as RiderLocationPayload;
    }
    return null;
  } catch {
    return null;
  }
}

export async function streamOrderTracking(
  orderId: string,
  actor: AuthUser,
  req: Request,
  res: Response,
  deps: TrackingDeps = {},
): Promise<void> {
  const targetPool = deps.pool ?? defaultPool;
  const redisClient = deps.redis ?? defaultRedis;
  const pubsub = deps.pubsub ?? sharedPubSub;
  const getNowMs = deps.nowMs ?? Date.now;
  const heartbeatMs = deps.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_MS;

  // Check existence and access before subscribing or opening the SSE stream.
  const initialCheck = await findOrderTrackingSnapshot(orderId, targetPool);
  if (!initialCheck) {
    throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Order not found');
  }
  if (actor.role !== 'admin' && actor.id !== initialCheck.customer_id) {
    throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Access denied');
  }

  let closed = false;
  let snapshotSent = false;
  let subscribedRiderChannel: string | null = null;
  const timers: { heartbeat?: NodeJS.Timeout } = {};
  const bufferedOrderMessages: string[] = [];

  let currentVersion = initialCheck.version;
  let currentStatus: OrderStatus = initialCheck.status;
  let currentRiderId: string | null = initialCheck.rider_id;
  let acceptedAt: Date | null = initialCheck.accepted_at;
  let lastRiderPos: (Coordinates & { stale: boolean }) | null = null;
  let emittedStale = false;
  const restaurant: Coordinates = {
    lat: initialCheck.restaurant_lat,
    lng: initialCheck.restaurant_lng,
  };
  const drop: Coordinates = {
    lat: initialCheck.drop_lat,
    lng: initialCheck.drop_lng,
  };

  let unregisterStream = () => {};
  const ordChan = orderChannel(orderId);

  const onRiderMessage = (raw: string): void => {
    if (closed || !snapshotSent) {
      return;
    }
    const loc = parseRiderLocationPayload(raw);
    if (!loc) return;

    const nowMs = getNowMs();
    const ageMs = Math.max(0, nowMs - loc.ts);
    const stale = ageMs > 60_000;
    lastRiderPos = { lat: loc.lat, lng: loc.lng, stale };
    emittedStale = stale;

    writeSseEvent(res, 'location', {
      lat: loc.lat,
      lng: loc.lng,
      age_seconds: Math.floor(ageMs / 1000),
      stale,
    });

    const etaSeconds = calculateEtaSeconds({
      status: currentStatus,
      acceptedAt,
      restaurant,
      drop,
      riderPosition: lastRiderPos,
      nowMs,
    });
    writeSseEvent(res, 'eta', { eta_seconds: etaSeconds });
  };

  const subscribeRiderIfNeeded = async (riderId: string | null): Promise<void> => {
    if (!riderId || closed) return;
    const chan = riderChannel(riderId);
    if (subscribedRiderChannel === chan) return;
    if (subscribedRiderChannel !== null) {
      await pubsub.unsubscribe(subscribedRiderChannel, onRiderMessage);
    }
    subscribedRiderChannel = chan;
    await pubsub.subscribe(chan, onRiderMessage);
  };

  const applyStatusUpdate = async (
    nextStatus: OrderStatus,
    nextRiderId: string | null,
    nextVersion: number,
    nextAcceptedAt?: Date | null,
  ): Promise<void> => {
    if (closed || nextVersion <= currentVersion) {
      return;
    }
    const riderChanged = nextRiderId !== null && nextRiderId !== currentRiderId;
    currentVersion = nextVersion;
    currentStatus = nextStatus;
    currentRiderId = nextRiderId;
    if (nextAcceptedAt !== undefined) {
      acceptedAt = nextAcceptedAt;
    } else if (nextStatus === 'ACCEPTED' && acceptedAt === null) {
      acceptedAt = new Date(getNowMs());
    }

    writeSseEvent(res, 'status', {
      status: currentStatus,
      rider_id: currentRiderId,
      version: currentVersion,
    });

    if (riderChanged && currentRiderId) {
      await subscribeRiderIfNeeded(currentRiderId);
      if (closed) return;
      const pos = await getRiderLastPosition(currentRiderId, {
        redis: redisClient,
        nowMs: getNowMs,
      });
      if (closed) return;
      if (pos) {
        lastRiderPos = { lat: pos.lat, lng: pos.lng, stale: pos.stale };
        emittedStale = pos.stale;
        writeSseEvent(res, 'location', {
          lat: pos.lat,
          lng: pos.lng,
          age_seconds: Math.floor(pos.ageMs / 1000),
          stale: pos.stale,
        });
      }
    }

    const etaSeconds = calculateEtaSeconds({
      status: currentStatus,
      acceptedAt,
      restaurant,
      drop,
      riderPosition: lastRiderPos,
      nowMs: getNowMs(),
    });
    writeSseEvent(res, 'eta', { eta_seconds: etaSeconds });

    if (currentStatus === 'DELIVERED' || currentStatus === 'CANCELLED') {
      cleanup();
    }
  };

  const onOrderMessage = (raw: string): void => {
    if (closed) return;
    if (!snapshotSent) {
      bufferedOrderMessages.push(raw);
      return;
    }
    const payload = parseOrderStatusPayload(raw);
    if (payload) {
      void applyStatusUpdate(payload.status, payload.rider_id, payload.version);
    }
  };

  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    unregisterStream();
    if (timers.heartbeat !== undefined) {
      clearInterval(timers.heartbeat);
    }
    void pubsub.unsubscribe(ordChan, onOrderMessage);
    if (subscribedRiderChannel !== null) {
      void pubsub.unsubscribe(subscribedRiderChannel, onRiderMessage);
    }
    if (!res.writableEnded) {
      res.end();
    }
  };

  // Attach disconnect handlers before any async subscribe/DB calls.
  req.on('close', cleanup);
  res.on('close', cleanup);
  unregisterStream = pubsub.registerStream(cleanup);

  await pubsub.subscribe(ordChan, onOrderMessage);
  if (closed) {
    cleanup();
    return;
  }

  if (deps.beforeSnapshotLoad) {
    await deps.beforeSnapshotLoad();
    if (closed) {
      cleanup();
      return;
    }
  }

  const snapshot = await findOrderTrackingSnapshot(orderId, targetPool);
  if (closed || !snapshot) {
    cleanup();
    return;
  }

  currentVersion = snapshot.version;
  currentStatus = snapshot.status;
  currentRiderId = snapshot.rider_id;
  acceptedAt = snapshot.accepted_at;

  let initialLocation: {
    lat: number;
    lng: number;
    age_seconds: number;
    stale: boolean;
  } | null = null;

  if (currentRiderId) {
    const pos = await getRiderLastPosition(currentRiderId, {
      redis: redisClient,
      nowMs: getNowMs,
    });
    if (closed) {
      cleanup();
      return;
    }
    if (pos) {
      lastRiderPos = { lat: pos.lat, lng: pos.lng, stale: pos.stale };
      emittedStale = pos.stale;
      initialLocation = {
        lat: pos.lat,
        lng: pos.lng,
        age_seconds: Math.floor(pos.ageMs / 1000),
        stale: pos.stale,
      };
    }
  }

  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();

  const initialEta = calculateEtaSeconds({
    status: currentStatus,
    acceptedAt,
    restaurant,
    drop,
    riderPosition: lastRiderPos,
    nowMs: getNowMs(),
  });

  writeSseEvent(res, 'snapshot', {
    order_id: snapshot.id,
    status: currentStatus,
    version: currentVersion,
    location: initialLocation,
    eta_seconds: initialEta,
  });
  snapshotSent = true;

  if (currentStatus === 'DELIVERED' || currentStatus === 'CANCELLED') {
    cleanup();
    return;
  }

  if (currentRiderId) {
    await subscribeRiderIfNeeded(currentRiderId);
    if (closed) {
      cleanup();
      return;
    }
  }

  for (const buffered of bufferedOrderMessages.splice(0)) {
    const payload = parseOrderStatusPayload(buffered);
    if (payload) {
      await applyStatusUpdate(
        payload.status,
        payload.rider_id,
        payload.version,
      );
      if (closed) return;
    }
  }

  let heartbeatBusy = false;
  timers.heartbeat = setInterval(() => {
    if (closed || heartbeatBusy) return;
    heartbeatBusy = true;
    void (async () => {
      if (!res.writableEnded) {
        res.write(': heartbeat\n\n');
      }
      // Recover any missed status/assignment event from PostgreSQL.
      const dbSnap = await findOrderTrackingSnapshot(orderId, targetPool);
      if (closed) return;
      if (dbSnap && dbSnap.version > currentVersion) {
        await applyStatusUpdate(
          dbSnap.status,
          dbSnap.rider_id,
          dbSnap.version,
          dbSnap.accepted_at,
        );
        if (closed) return;
      }

      if (currentRiderId) {
        const pos = await getRiderLastPosition(currentRiderId, {
          redis: redisClient,
          nowMs: getNowMs,
        });
        if (closed) return;
        if (pos && pos.stale && !emittedStale) {
          emittedStale = true;
          lastRiderPos = { lat: pos.lat, lng: pos.lng, stale: true };
          writeSseEvent(res, 'location', {
            lat: pos.lat,
            lng: pos.lng,
            age_seconds: Math.floor(pos.ageMs / 1000),
            stale: true,
          });
          writeSseEvent(res, 'eta', { eta_seconds: null });
        }
      }
    })()
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : 'Unknown error';
        console.error(`Tracking heartbeat error for order ${orderId}:`, msg);
      })
      .finally(() => {
        heartbeatBusy = false;
      });
  }, heartbeatMs);
  timers.heartbeat.unref();
}
