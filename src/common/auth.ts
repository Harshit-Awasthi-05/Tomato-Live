import type { NextFunction, Request, Response } from 'express';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { getEnv } from '../config/env.js';
import { AppError, ERROR_CODES } from './errors.js';

export const USER_ROLES = [
  'customer',
  'restaurant',
  'rider',
  'admin',
] as const;

export type UserRole = (typeof USER_ROLES)[number];

export interface AuthUser {
  id: string;
  role: UserRole;
}

declare module 'express-serve-static-core' {
  interface Request {
    user?: AuthUser;
  }
}

const jwtPayloadSchema = z.object({
  sub: z.string().uuid(),
  role: z.enum(USER_ROLES),
});

export function signAccessToken(user: AuthUser): string {
  const env = getEnv();
  return jwt.sign({ role: user.role }, env.JWT_SECRET, {
    algorithm: 'HS256',
    expiresIn: '7d',
    subject: user.id,
  });
}

export function verifyAccessToken(token: string): AuthUser {
  const env = getEnv();
  try {
    const decoded = jwt.verify(token, env.JWT_SECRET, {
      algorithms: ['HS256'],
    });
    const parsed = jwtPayloadSchema.safeParse(decoded);
    if (!parsed.success) {
      throw new AppError(
        401,
        ERROR_CODES.UNAUTHORIZED,
        'Invalid or expired token',
      );
    }
    return {
      id: parsed.data.sub,
      role: parsed.data.role,
    };
  } catch (err) {
    if (err instanceof AppError) {
      throw err;
    }
    throw new AppError(
      401,
      ERROR_CODES.UNAUTHORIZED,
      'Invalid or expired token',
    );
  }
}

export function requireAuth(
  req: Request,
  _res: Response,
  next: NextFunction,
): void {
  const header = req.headers.authorization;
  if (typeof header !== 'string' || !header.startsWith('Bearer ')) {
    throw new AppError(
      401,
      ERROR_CODES.UNAUTHORIZED,
      'Missing or invalid authorization header',
    );
  }

  const token = header.slice('Bearer '.length).trim();
  if (token.length === 0) {
    throw new AppError(
      401,
      ERROR_CODES.UNAUTHORIZED,
      'Missing or invalid authorization header',
    );
  }

  req.user = verifyAccessToken(token);
  next();
}

export function requireRole(...allowedRoles: UserRole[]) {
  return (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user) {
      throw new AppError(
        401,
        ERROR_CODES.UNAUTHORIZED,
        'Authentication required',
      );
    }

    if (!allowedRoles.includes(req.user.role)) {
      throw new AppError(
        403,
        ERROR_CODES.FORBIDDEN,
        'Insufficient permissions',
      );
    }

    next();
  };
}
