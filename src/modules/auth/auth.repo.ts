import type { Pool, PoolClient } from 'pg';
import type { UserRole } from '../../common/auth.js';
import { pool as defaultPool } from '../../db/pg.js';

export interface UserRow {
  id: string;
  role: UserRole;
  name: string;
  email: string | null;
  password_hash: string | null;
  created_at: Date;
}

export interface CreateActorUserParams {
  role: 'customer' | 'restaurant' | 'rider';
  name: string;
  email: string;
  passwordHash: string;
  lat?: number | undefined;
  lng?: number | undefined;
  capacity?: number | undefined;
}

async function runInTransaction<T>(
  targetPool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await targetPool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export async function findUserByEmail(
  email: string,
  targetPool: Pool = defaultPool,
): Promise<UserRow | null> {
  const result = await targetPool.query<UserRow>(
    `SELECT id, role, name, email, password_hash, created_at
     FROM users
     WHERE email = $1`,
    [email],
  );
  return result.rows[0] ?? null;
}

export async function createActorUser(
  params: CreateActorUserParams,
  targetPool: Pool = defaultPool,
): Promise<UserRow> {
  return runInTransaction(targetPool, async (client) => {
    const userResult = await client.query<UserRow>(
      `INSERT INTO users (role, name, email, password_hash)
       VALUES ($1, $2, $3, $4)
       RETURNING id, role, name, email, password_hash, created_at`,
      [params.role, params.name, params.email, params.passwordHash],
    );
    const user = userResult.rows[0];
    if (!user) {
      throw new Error('Failed to insert user');
    }

    if (params.role === 'customer') {
      await client.query(
        'INSERT INTO customers (user_id, lat, lng) VALUES ($1, $2, $3)',
        [user.id, params.lat, params.lng],
      );
    } else if (params.role === 'restaurant') {
      await client.query(
        'INSERT INTO restaurants (user_id, lat, lng) VALUES ($1, $2, $3)',
        [user.id, params.lat, params.lng],
      );
    } else {
      await client.query(
        'INSERT INTO riders (user_id, capacity) VALUES ($1, $2)',
        [user.id, params.capacity ?? 2],
      );
    }

    return user;
  });
}
