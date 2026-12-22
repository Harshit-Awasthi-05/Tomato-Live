import type { OrderStatus } from '../orders/orders.state-machine.js';

const EARTH_RADIUS_KM = 6371;
const ROAD_FACTOR = 1.3;
const SPEED_KM_PER_HOUR = 20;
const PREP_DURATION_MS = 15 * 60 * 1000;

export interface Coordinates {
  lat: number;
  lng: number;
}

export interface EtaInput {
  status: OrderStatus;
  acceptedAt: Date | null;
  restaurant: Coordinates;
  drop: Coordinates;
  riderPosition: (Coordinates & { stale: boolean }) | null;
  nowMs?: number;
}

export function haversineKm(a: Coordinates, b: Coordinates): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);
  const h =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.sqrt(h));
}

export function travelSeconds(distanceKm: number): number {
  const hours = (distanceKm * ROAD_FACTOR) / SPEED_KM_PER_HOUR;
  return Math.round(hours * 3600);
}

export function calculateEtaSeconds(input: EtaInput): number | null {
  if (input.status === 'DELIVERED' || input.status === 'CANCELLED') {
    return null;
  }

  if (input.riderPosition === null || input.riderPosition.stale) {
    return null;
  }

  if (input.status === 'PICKED_UP') {
    return travelSeconds(haversineKm(input.riderPosition, input.drop));
  }

  const nowMs = input.nowMs ?? Date.now();
  let remainingPrepSec = 0;
  if (input.status !== 'READY') {
    if (input.acceptedAt === null) {
      remainingPrepSec = PREP_DURATION_MS / 1000;
    } else {
      remainingPrepSec = Math.max(
        0,
        Math.round((input.acceptedAt.getTime() + PREP_DURATION_MS - nowMs) / 1000),
      );
    }
  }

  const riderToRestSec = travelSeconds(
    haversineKm(input.riderPosition, input.restaurant),
  );
  const restToDropSec = travelSeconds(
    haversineKm(input.restaurant, input.drop),
  );

  return Math.max(riderToRestSec, remainingPrepSec) + restToDropSec;
}
