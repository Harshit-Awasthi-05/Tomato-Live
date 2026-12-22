import type { Redis } from 'ioredis';
import { redis as defaultRedis } from '../../db/redis.js';

export const RIDERS_GEO_KEY = 'riders:geo';
export const RIDERS_LASTSEEN_KEY = 'riders:lastseen';
export const OFFLINE_THRESHOLD_MS = 60_000;

export function riderChannel(riderId: string): string {
  return `channel:rider:${riderId}`;
}

// Remove riders whose lastseen < (nowMs - 60_000), i.e. age > 60_000 ms, atomically from both keys.
const CLEANUP_STALE_RIDERS_LUA = `
local cutoff = '(' .. ARGV[1]
local stale = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', cutoff)
if #stale == 0 then
  return 0
end
for i = 1, #stale, 500 do
  local stop = math.min(i + 499, #stale)
  redis.call('ZREM', KEYS[1], unpack(stale, i, stop))
  redis.call('ZREM', KEYS[2], unpack(stale, i, stop))
end
return #stale
`;

function assertPipelineOk(
  results: Array<[Error | null, unknown]> | null,
): Array<[Error | null, unknown]> {
  if (results === null) {
    throw new Error('Redis pipeline returned null');
  }
  for (const [err] of results) {
    if (err !== null) {
      throw err;
    }
  }
  return results;
}

export async function saveRiderLocation(
  riderId: string,
  lat: number,
  lng: number,
  nowMs: number,
  redisClient: Redis = defaultRedis,
): Promise<void> {
  const payload = JSON.stringify({
    rider_id: riderId,
    lat,
    lng,
    ts: nowMs,
  });

  const pipeline = redisClient.pipeline();
  // Redis GEOADD expects longitude first, then latitude.
  pipeline.geoadd(RIDERS_GEO_KEY, lng, lat, riderId);
  pipeline.zadd(RIDERS_LASTSEEN_KEY, nowMs, riderId);
  pipeline.publish(riderChannel(riderId), payload);

  const results = await pipeline.exec();
  assertPipelineOk(results);
}

export async function cleanupStaleRidersInRedis(
  nowMs: number,
  redisClient: Redis = defaultRedis,
): Promise<number> {
  const cutoffMs = nowMs - OFFLINE_THRESHOLD_MS;
  const removed = await redisClient.eval(
    CLEANUP_STALE_RIDERS_LUA,
    2,
    RIDERS_LASTSEEN_KEY,
    RIDERS_GEO_KEY,
    cutoffMs,
  );
  return Number(removed);
}

export interface NearbyRider {
  riderId: string;
  distanceKm: number;
}

export async function queryNearestOnlineRiders(
  lat: number,
  lng: number,
  radiusKm: number,
  limit: number,
  nowMs: number,
  redisClient: Redis = defaultRedis,
): Promise<NearbyRider[]> {
  const raw = (await redisClient.geosearch(
    RIDERS_GEO_KEY,
    'FROMLONLAT',
    lng,
    lat,
    'BYRADIUS',
    radiusKm,
    'km',
    'ASC',
    'COUNT',
    limit,
    'WITHDIST',
  )) as Array<[string, string]>;

  if (raw.length === 0) {
    return [];
  }

  const ids = raw.map(([riderId]) => riderId);
  const scores = await redisClient.zmscore(RIDERS_LASTSEEN_KEY, ...ids);

  const online: NearbyRider[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i];
    const score = scores[i];
    if (!entry || score === null || score === undefined) {
      continue;
    }
    const ageMs = nowMs - Number(score);
    if (ageMs <= OFFLINE_THRESHOLD_MS) {
      online.push({
        riderId: entry[0],
        distanceKm: Number(entry[1]),
      });
    }
  }
  return online;
}

export interface RiderLastPosition {
  lat: number;
  lng: number;
  ageMs: number;
  stale: boolean;
}

export async function queryRiderLastPosition(
  riderId: string,
  nowMs: number,
  redisClient: Redis = defaultRedis,
): Promise<RiderLastPosition | null> {
  const pipeline = redisClient.pipeline();
  pipeline.geopos(RIDERS_GEO_KEY, riderId);
  pipeline.zscore(RIDERS_LASTSEEN_KEY, riderId);

  const results = assertPipelineOk(await pipeline.exec());
  const geoposResult = results[0]?.[1] as Array<[string, string] | null> | undefined;
  const coords = geoposResult?.[0];
  const scoreRaw = results[1]?.[1] as string | null | undefined;

  if (!coords || scoreRaw === null || scoreRaw === undefined) {
    return null;
  }

  const lastSeenMs = Number(scoreRaw);
  const ageMs = Math.max(0, nowMs - lastSeenMs);
  return {
    lng: Number(coords[0]),
    lat: Number(coords[1]),
    ageMs,
    stale: ageMs > OFFLINE_THRESHOLD_MS,
  };
}
