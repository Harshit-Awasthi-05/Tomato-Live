import type { Pool } from 'pg';
import { AppError, ERROR_CODES } from '../../common/errors.js';
import { pool as defaultPool } from '../../db/pg.js';

const MAX_TOTAL_EVAL_USERS = 200_000;

export interface EvalUserInsert {
  id: string;
  role: 'rider' | 'restaurant' | 'customer';
  name: string;
}

export interface EvalRiderInsert {
  userId: string;
  capacity: number;
}

export interface EvalLocationInsert {
  userId: string;
  lat: number;
  lng: number;
}

export interface InsertEvalActorsParams {
  users: EvalUserInsert[];
  riders: EvalRiderInsert[];
  restaurants: EvalLocationInsert[];
  customers: EvalLocationInsert[];
}

export async function insertEvalActors(
  params: InsertEvalActorsParams,
  targetPool: Pool = defaultPool,
  afterUsersInsert?: () => Promise<void>,
): Promise<void> {
  if (params.users.length === 0) {
    return;
  }

  const client = await targetPool.connect();
  try {
    await client.query('BEGIN');

    const countRes = await client.query<{ count: number }>(
      'SELECT count(*)::int AS count FROM users WHERE email IS NULL',
    );
    const existingEvalUsers = countRes.rows[0]?.count ?? 0;
    if (existingEvalUsers + params.users.length > MAX_TOTAL_EVAL_USERS) {
      throw new AppError(
        429,
        ERROR_CODES.RATE_LIMITED,
        'Eval actor limit exceeded',
      );
    }

    await client.query(
      `INSERT INTO users (id, role, name, email, password_hash)
       SELECT id, role, name, NULL, NULL
       FROM unnest($1::uuid[], $2::text[], $3::text[]) AS t(id, role, name)`,
      [
        params.users.map((u) => u.id),
        params.users.map((u) => u.role),
        params.users.map((u) => u.name),
      ],
    );

    if (afterUsersInsert) {
      await afterUsersInsert();
    }

    if (params.riders.length > 0) {
      await client.query(
        `INSERT INTO riders (user_id, capacity)
         SELECT user_id, capacity
         FROM unnest($1::uuid[], $2::int[]) AS t(user_id, capacity)`,
        [
          params.riders.map((r) => r.userId),
          params.riders.map((r) => r.capacity),
        ],
      );
    }

    if (params.restaurants.length > 0) {
      await client.query(
        `INSERT INTO restaurants (user_id, lat, lng)
         SELECT user_id, lat, lng
         FROM unnest($1::uuid[], $2::double precision[], $3::double precision[]) AS t(user_id, lat, lng)`,
        [
          params.restaurants.map((r) => r.userId),
          params.restaurants.map((r) => r.lat),
          params.restaurants.map((r) => r.lng),
        ],
      );
    }

    if (params.customers.length > 0) {
      await client.query(
        `INSERT INTO customers (user_id, lat, lng)
         SELECT user_id, lat, lng
         FROM unnest($1::uuid[], $2::double precision[], $3::double precision[]) AS t(user_id, lat, lng)`,
        [
          params.customers.map((c) => c.userId),
          params.customers.map((c) => c.lat),
          params.customers.map((c) => c.lng),
        ],
      );
    }

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}
