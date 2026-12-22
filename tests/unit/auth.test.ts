import http from 'node:http';
import express from 'express';
import jwt from 'jsonwebtoken';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  requireAuth,
  requireRole,
  signAccessToken,
  verifyAccessToken,
} from '../../src/common/auth.js';
import { createApp } from '../../src/app.js';
import { errorHandler, notFoundHandler } from '../../src/common/errors.js';
import { getEnv } from '../../src/config/env.js';

const SAMPLE_UUID = '11111111-1111-4111-8111-111111111111';

describe('JWT & auth middleware (unit)', () => {
  let baseUrl = '';
  let closeServer: () => Promise<void>;

  beforeAll(async () => {
    const app = express();
    app.get('/protected', requireAuth, (req, res) => {
      res.status(200).json({ user: req.user });
    });
    app.get(
      '/admin-only',
      requireAuth,
      requireRole('admin'),
      (req, res) => {
        res.status(200).json({ user: req.user });
      },
    );
    app.use(notFoundHandler);
    app.use(errorHandler);

    const server = http.createServer(app);
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (addr === null || typeof addr !== 'object') {
      throw new Error('Expected address');
    }
    baseUrl = `http://127.0.0.1:${addr.port}`;
    closeServer = () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
  });

  afterAll(async () => {
    await closeServer();
  });

  it('signs and verifies HS256 access tokens', () => {
    const token = signAccessToken({ id: SAMPLE_UUID, role: 'customer' });
    expect(verifyAccessToken(token)).toEqual({
      id: SAMPLE_UUID,
      role: 'customer',
    });
  });

  it('rejects alg: none tokens', () => {
    const header = Buffer.from(
      JSON.stringify({ alg: 'none', typ: 'JWT' }),
    ).toString('base64url');
    const payload = Buffer.from(
      JSON.stringify({ sub: SAMPLE_UUID, role: 'admin' }),
    ).toString('base64url');
    const unsigned = `${header}.${payload}.`;

    expect(() => verifyAccessToken(unsigned)).toThrow(/Invalid or expired token/);
  });

  it('rejects wrong-algorithm tokens (HS384)', () => {
    const env = getEnv();
    const token = jwt.sign({ role: 'admin' }, env.JWT_SECRET, {
      algorithm: 'HS384',
      subject: SAMPLE_UUID,
    });

    expect(() => verifyAccessToken(token)).toThrow(/Invalid or expired token/);
  });

  it('rejects tokens with invalid payload schema', () => {
    const env = getEnv();
    const token = jwt.sign({ role: 'superadmin' }, env.JWT_SECRET, {
      algorithm: 'HS256',
      subject: 'not-a-uuid',
    });

    expect(() => verifyAccessToken(token)).toThrow(/Invalid or expired token/);
  });

  it('returns 401 when token is missing or invalid', async () => {
    const missing = await fetch(`${baseUrl}/protected`);
    expect(missing.status).toBe(401);

    const invalid = await fetch(`${baseUrl}/protected`, {
      headers: { authorization: 'Bearer invalid.token.here' },
    });
    expect(invalid.status).toBe(401);
  });

  it('returns 403 for wrong role and 200 for allowed role', async () => {
    const customerToken = signAccessToken({ id: SAMPLE_UUID, role: 'customer' });
    const forbidden = await fetch(`${baseUrl}/admin-only`, {
      headers: { authorization: `Bearer ${customerToken}` },
    });
    expect(forbidden.status).toBe(403);

    const adminToken = signAccessToken({ id: SAMPLE_UUID, role: 'admin' });
    const allowed = await fetch(`${baseUrl}/admin-only`, {
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toEqual({
      user: { id: SAMPLE_UUID, role: 'admin' },
    });
  });

  it('does not log tokens on auth errors', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await fetch(`${baseUrl}/protected`, {
        headers: { authorization: 'Bearer secret-token-value' },
      });
      const logged = errorSpy.mock.calls.flat().join(' ');
      expect(logged).not.toContain('secret-token-value');
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('ignores X-Forwarded-For unless trustProxy is enabled', () => {
    const directApp = createApp({ trustProxy: false });
    expect(directApp.get('trust proxy')).toBe(false);

    const proxiedApp = createApp({ trustProxy: true });
    expect(proxiedApp.get('trust proxy')).toBe(1);
  });
});
