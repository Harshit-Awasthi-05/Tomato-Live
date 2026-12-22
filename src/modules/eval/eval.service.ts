import { randomUUID } from 'node:crypto';
import { randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { signAccessToken } from '../../common/auth.js';
import { pool as defaultPool } from '../../db/pg.js';
import {
  insertEvalActors,
  type EvalLocationInsert,
  type EvalRiderInsert,
  type EvalUserInsert,
} from './eval.repo.js';

const METERS_PER_DEGREE_LAT = 111_320;
const MAX_JITTER_METERS = 1000;

export interface CreateEvalActorsInput {
  riders: number;
  restaurants: number;
  customers: number;
  near: { lat: number; lng: number };
  rider_capacity: number;
}

export interface EvalActorsResponse {
  riders: Array<{ id: string; token: string; capacity: number }>;
  restaurants: Array<{ id: string; token: string }>;
  customers: Array<{ id: string; token: string }>;
}

function clampLat(lat: number): number {
  return Math.max(-90, Math.min(90, lat));
}

function wrapLng(lng: number): number {
  const wrapped = ((((lng + 180) % 360) + 360) % 360) - 180;
  return wrapped === -180 && lng > 0 ? 180 : wrapped;
}

function cryptoRandomUnit(): number {
  return randomBytes(4).readUInt32BE(0) / 0x100000000;
}

export function randomPointWithin1Km(near: {
  lat: number;
  lng: number;
}): { lat: number; lng: number } {
  // sqrt(random) spreads points uniformly by area inside the 1 km circle.
  const distanceMeters = MAX_JITTER_METERS * Math.sqrt(cryptoRandomUnit());
  const angle = cryptoRandomUnit() * 2 * Math.PI;
  const dy = distanceMeters * Math.sin(angle);
  const dx = distanceMeters * Math.cos(angle);

  const lat = clampLat(near.lat + dy / METERS_PER_DEGREE_LAT);
  const cosLat = Math.max(Math.cos((lat * Math.PI) / 180), 1e-6);
  const lng = wrapLng(near.lng + dx / (METERS_PER_DEGREE_LAT * cosLat));

  return { lat, lng };
}

export async function createEvalActors(
  input: CreateEvalActorsInput,
  targetPool: Pool = defaultPool,
  afterUsersInsert?: () => Promise<void>,
): Promise<EvalActorsResponse> {
  const users: EvalUserInsert[] = [];
  const ridersInsert: EvalRiderInsert[] = [];
  const restaurantsInsert: EvalLocationInsert[] = [];
  const customersInsert: EvalLocationInsert[] = [];

  const riders: EvalActorsResponse['riders'] = [];
  const restaurants: EvalActorsResponse['restaurants'] = [];
  const customers: EvalActorsResponse['customers'] = [];

  for (let i = 1; i <= input.riders; i++) {
    const id = randomUUID();
    users.push({ id, role: 'rider', name: `eval-rider-${i}` });
    ridersInsert.push({ userId: id, capacity: input.rider_capacity });
    riders.push({
      id,
      token: signAccessToken({ id, role: 'rider' }),
      capacity: input.rider_capacity,
    });
  }

  for (let i = 1; i <= input.restaurants; i++) {
    const id = randomUUID();
    const point = randomPointWithin1Km(input.near);
    users.push({ id, role: 'restaurant', name: `eval-restaurant-${i}` });
    restaurantsInsert.push({ userId: id, lat: point.lat, lng: point.lng });
    restaurants.push({
      id,
      token: signAccessToken({ id, role: 'restaurant' }),
    });
  }

  for (let i = 1; i <= input.customers; i++) {
    const id = randomUUID();
    const point = randomPointWithin1Km(input.near);
    users.push({ id, role: 'customer', name: `eval-customer-${i}` });
    customersInsert.push({ userId: id, lat: point.lat, lng: point.lng });
    customers.push({
      id,
      token: signAccessToken({ id, role: 'customer' }),
    });
  }

  await insertEvalActors(
    {
      users,
      riders: ridersInsert,
      restaurants: restaurantsInsert,
      customers: customersInsert,
    },
    targetPool,
    afterUsersInsert,
  );

  return { riders, restaurants, customers };
}
