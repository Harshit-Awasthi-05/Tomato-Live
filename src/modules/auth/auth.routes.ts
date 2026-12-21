import { Router } from 'express';
import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { z } from 'zod';
import { USER_ROLES } from '../../common/auth.js';
import { pool as defaultPool } from '../../db/pg.js';
import { redis as defaultRedis } from '../../db/redis.js';
import { loginUser, registerUser } from './auth.service.js';

const passwordSchema = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .refine((val) => Buffer.byteLength(val, 'utf8') <= 72, {
    message: 'Password must be at most 72 bytes',
  });

const emailSchema = z.string().trim().toLowerCase().email('Invalid email');

const registerSchema = z
  .object({
    name: z.string().trim().min(1, 'Name is required'),
    email: emailSchema,
    password: passwordSchema,
    role: z.enum(USER_ROLES),
    lat: z.number().min(-90).max(90).optional(),
    lng: z.number().min(-180).max(180).optional(),
  })
  .superRefine((data, ctx) => {
    if (data.role === 'customer' || data.role === 'restaurant') {
      if (data.lat === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['lat'],
          message: 'lat is required for customer and restaurant',
        });
      }
      if (data.lng === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['lng'],
          message: 'lng is required for customer and restaurant',
        });
      }
    }
  });

const loginSchema = z.object({
  email: emailSchema,
  password: z.string().min(1, 'Password is required'),
});

export interface AuthRouterDeps {
  pool?: Pool;
  redis?: Redis;
}

export function createAuthRouter(deps: AuthRouterDeps = {}): Router {
  const router = Router();
  const targetPool = deps.pool ?? defaultPool;
  const redisClient = deps.redis ?? defaultRedis;

  router.post('/register', async (req, res) => {
    const parsed = registerSchema.parse(req.body);
    const result = await registerUser(parsed, targetPool);
    res.status(201).json(result);
  });

  router.post('/login', async (req, res) => {
    const parsed = loginSchema.parse(req.body);
    const ip = req.ip ?? req.socket.remoteAddress ?? 'unknown';
    const result = await loginUser(parsed, ip, targetPool, redisClient);
    res.status(200).json(result);
  });

  return router;
}
