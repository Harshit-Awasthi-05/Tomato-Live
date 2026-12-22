import type { Redis } from 'ioredis';
import { redis as defaultRedis } from '../../db/redis.js';
import {
  cleanupStaleRidersInRedis,
  queryNearestOnlineRiders,
  queryRiderLastPosition,
  saveRiderLocation,
  type NearbyRider,
  type RiderLastPosition,
} from './riders.repo.js';

const DEFAULT_RADIUS_KM = 5;
const DEFAULT_LIMIT = 200;
const CLEANUP_INTERVAL_MS = 10_000;

export interface RidersServiceDeps {
  redis?: Redis;
  nowMs?: () => number;
}

export async function recordRiderLocation(
  riderId: string,
  lat: number,
  lng: number,
  deps: RidersServiceDeps = {},
): Promise<void> {
  const now = deps.nowMs ? deps.nowMs() : Date.now();
  await saveRiderLocation(riderId, lat, lng, now, deps.redis ?? defaultRedis);
}

export async function cleanupStaleRiders(
  deps: RidersServiceDeps = {},
): Promise<number> {
  const now = deps.nowMs ? deps.nowMs() : Date.now();
  return cleanupStaleRidersInRedis(now, deps.redis ?? defaultRedis);
}

export async function findNearestOnlineRiders(
  params: {
    lat: number;
    lng: number;
    radiusKm?: number;
    limit?: number;
  },
  deps: RidersServiceDeps = {},
): Promise<NearbyRider[]> {
  const now = deps.nowMs ? deps.nowMs() : Date.now();
  return queryNearestOnlineRiders(
    params.lat,
    params.lng,
    params.radiusKm ?? DEFAULT_RADIUS_KM,
    params.limit ?? DEFAULT_LIMIT,
    now,
    deps.redis ?? defaultRedis,
  );
}

export async function getRiderLastPosition(
  riderId: string,
  deps: RidersServiceDeps = {},
): Promise<RiderLastPosition | null> {
  const now = deps.nowMs ? deps.nowMs() : Date.now();
  return queryRiderLastPosition(riderId, now, deps.redis ?? defaultRedis);
}

export function startOfflineCleanupTimer(
  deps: RidersServiceDeps = {},
  intervalMs: number = CLEANUP_INTERVAL_MS,
): () => void {
  let running = false;
  const timer = setInterval(() => {
    if (running) {
      return;
    }
    running = true;
    void cleanupStaleRiders(deps)
      .catch((err: unknown) => {
        const message = err instanceof Error ? err.message : 'Unknown error';
        console.error('Rider offline cleanup failed:', message);
      })
      .finally(() => {
        running = false;
      });
  }, intervalMs);

  // Do not keep the event loop alive solely for the cleanup timer.
  timer.unref();

  return () => {
    clearInterval(timer);
  };
}
