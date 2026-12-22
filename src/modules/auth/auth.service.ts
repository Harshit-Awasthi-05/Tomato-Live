import { randomBytes } from 'node:crypto';
import bcrypt from 'bcrypt';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { signAccessToken, type UserRole } from '../../common/auth.js';
import { AppError, ERROR_CODES } from '../../common/errors.js';
import {
  checkLoginRateLimit,
  clearLoginFailures,
  recordLoginFailure,
} from '../../common/rate-limit.js';
import { pool as defaultPool } from '../../db/pg.js';
import { redis as defaultRedis } from '../../db/redis.js';
import { createActorUser, findUserByEmail } from './auth.repo.js';

const BCRYPT_ROUNDS = 10;
// Generated once at startup; compared against when the email does not exist, to keep login timing uniform.
const DUMMY_BCRYPT_HASH = bcrypt.hashSync(
  randomBytes(16).toString('hex'),
  BCRYPT_ROUNDS,
);

export interface RegisterInput {
  name: string;
  email: string;
  password: string;
  role: UserRole;
  lat?: number | undefined;
  lng?: number | undefined;
}

export interface RegisterResult {
  user: {
    id: string;
    name: string;
    email: string;
    role: UserRole;
    created_at: string;
  };
  token: string;
}

export interface LoginInput {
  email: string;
  password: string;
}

function isPgUniqueViolation(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    'code' in err &&
    (err as { code?: string }).code === '23505'
  );
}

export async function registerUser(
  input: RegisterInput,
  targetPool: Pool = defaultPool,
): Promise<RegisterResult> {
  if (input.role === 'admin') {
    throw new AppError(
      403,
      ERROR_CODES.FORBIDDEN,
      'Public registration cannot create an admin',
    );
  }

  const passwordHash = await bcrypt.hash(input.password, BCRYPT_ROUNDS);

  try {
    const user = await createActorUser(
      {
        role: input.role,
        name: input.name,
        email: input.email,
        passwordHash,
        lat: input.lat,
        lng: input.lng,
        capacity: 2,
      },
      targetPool,
    );

    const token = signAccessToken({ id: user.id, role: user.role });
    return {
      user: {
        id: user.id,
        name: user.name,
        email: user.email ?? input.email,
        role: user.role,
        created_at: user.created_at.toISOString(),
      },
      token,
    };
  } catch (err) {
    if (isPgUniqueViolation(err)) {
      throw new AppError(
        409,
        ERROR_CODES.CONFLICT,
        'Email is already registered',
      );
    }
    throw err;
  }
}

export async function loginUser(
  input: LoginInput,
  ip: string,
  targetPool: Pool = defaultPool,
  redisClient: Redis = defaultRedis,
): Promise<{ token: string }> {
  await checkLoginRateLimit(ip, input.email, redisClient);

  const user = await findUserByEmail(input.email, targetPool);
  const hashToCheck = user?.password_hash ?? DUMMY_BCRYPT_HASH;
  const passwordMatches = await bcrypt.compare(input.password, hashToCheck);

  if (!user || !user.password_hash || !passwordMatches) {
    await recordLoginFailure(ip, input.email, redisClient);
    throw new AppError(
      401,
      ERROR_CODES.UNAUTHORIZED,
      'Invalid email or password',
    );
  }

  await clearLoginFailures(ip, input.email, redisClient);
  const token = signAccessToken({ id: user.id, role: user.role });
  return { token };
}
