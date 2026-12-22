import http from 'node:http';
import express from 'express';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { createApp } from '../../src/app.js';
import {
  AppError,
  ERROR_CODES,
  errorHandler,
  notFoundHandler,
} from '../../src/common/errors.js';

async function startTestServer(app: express.Express): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address !== 'object') {
    throw new Error('Expected server address object');
  }
  return {
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
}

describe('shared error handling', () => {
  let baseUrl = '';
  let closeApp: () => Promise<void>;

  beforeAll(async () => {
    const started = await startTestServer(createApp());
    baseUrl = started.baseUrl;
    closeApp = started.close;
  });

  afterAll(async () => {
    await closeApp();
  });

  it('returns 404 in shared error format for unknown routes without stack traces', async () => {
    const res = await fetch(`${baseUrl}/does-not-exist`);
    expect(res.status).toBe(404);
    expect(res.headers.get('x-powered-by')).toBeNull();
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      error: {
        code: ERROR_CODES.NOT_FOUND,
        message: 'Route not found',
        details: {},
      },
    });
  });

  it('returns 400 INVALID_JSON for malformed JSON bodies', async () => {
    const res = await fetch(`${baseUrl}/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"broken": ',
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      error: {
        code: ERROR_CODES.INVALID_JSON,
        message: 'Invalid JSON body',
        details: {},
      },
    });
  });

  it('returns 413 PAYLOAD_TOO_LARGE for oversized JSON bodies', async () => {
    const oversized = JSON.stringify({ data: 'x'.repeat(120 * 1024) });
    const res = await fetch(`${baseUrl}/`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: oversized,
    });
    expect(res.status).toBe(413);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body).toEqual({
      error: {
        code: ERROR_CODES.PAYLOAD_TOO_LARGE,
        message: 'Request body too large',
        details: {},
      },
    });
  });

  it('formats AppError, ZodError (without echoing values), and hides 500 secrets/stacks', async () => {
    const testApp = express();
    testApp.use(express.json({ limit: '100kb' }));

    testApp.get('/app-error', () => {
      throw new AppError(
        409,
        ERROR_CODES.ILLEGAL_TRANSITION,
        'Cannot transition order',
        { from: 'DELIVERED', to: 'CANCELLED' },
      );
    });

    testApp.post('/zod-error', (req, res) => {
      const schema = z.object({ password: z.string().min(8) });
      schema.parse(req.body);
      res.status(200).json({ ok: true });
    });

    testApp.get('/boom', async () => {
      throw new Error(
        'db failed at postgres://app:super-secret-password-123@db.internal:5432/tomato',
      );
    });

    testApp.use(notFoundHandler);
    testApp.use(errorHandler);

    const started = await startTestServer(testApp);
    try {
      const appErrRes = await fetch(`${started.baseUrl}/app-error`);
      expect(appErrRes.status).toBe(409);
      expect(await appErrRes.json()).toEqual({
        error: {
          code: ERROR_CODES.ILLEGAL_TRANSITION,
          message: 'Cannot transition order',
          details: { from: 'DELIVERED', to: 'CANCELLED' },
        },
      });

      const zodRes = await fetch(`${started.baseUrl}/zod-error`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'short' }),
      });
      expect(zodRes.status).toBe(400);
      const zodText = await zodRes.text();
      expect(zodText).not.toContain('short');
      const zodJson = JSON.parse(zodText) as {
        error: { code: string; details: { issues: Array<{ path: string; message: string }> } };
      };
      expect(zodJson.error.code).toBe(ERROR_CODES.VALIDATION_ERROR);
      expect(zodJson.error.details.issues[0]?.path).toBe('password');

      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const boomRes = await fetch(`${started.baseUrl}/boom?secretQuery=xyz`);
        expect(boomRes.status).toBe(500);
        const boomText = await boomRes.text();
        expect(boomText).not.toContain('super-secret-password-123');
        expect(boomText).not.toContain('at ');
        expect(JSON.parse(boomText)).toEqual({
          error: {
            code: ERROR_CODES.INTERNAL_ERROR,
            message: 'Internal server error',
            details: {},
          },
        });

        const logged = errSpy.mock.calls.flat().join(' ');
        expect(logged).toContain('[redacted]');
        expect(logged).toContain('GET /boom');
        expect(logged).not.toContain('super-secret-password-123');
        expect(logged).not.toContain('secretQuery');
      } finally {
        errSpy.mockRestore();
      }
    } finally {
      await started.close();
    }
  });

  it('redacts connection-string passwords containing ) or \' in both message and stack', async () => {
    const testApp = express();
    testApp.get('/boom-special', () => {
      const err = new Error(
        "failed redis://u:pw'secret)1@redis.internal:6379 and postgresql://u:pw)secret'2@pg.internal:5432/db",
      );
      err.stack =
        "Error: rediss://u:stack'pw)3@cache.internal:6380\n    at handler (app.ts:1:1)";
      throw err;
    });
    testApp.use(errorHandler);

    const started = await startTestServer(testApp);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await fetch(`${started.baseUrl}/boom-special`);
      expect(res.status).toBe(500);
      const logged = errSpy.mock.calls.flat().join(' ');
      expect(logged).toContain('[redacted]');
      expect(logged).not.toContain("pw'secret)1");
      expect(logged).not.toContain("pw)secret'2");
      expect(logged).not.toContain("stack'pw)3");
    } finally {
      errSpy.mockRestore();
      await started.close();
    }
  });

  it('redacts connection strings in errorName, request_id, and route before logging', async () => {
    const testApp = express();
    testApp.use((req, _res, next) => {
      (req as express.Request & { id?: string }).id =
        'req-postgres://u:reqid-secret@pg.internal:5432/db';
      next();
    });
    testApp.get('/orders/*target', () => {
      const err = new Error('boom');
      err.name = 'redis://u:name-secret@redis.internal:6379';
      throw err;
    });
    testApp.use(errorHandler);

    const started = await startTestServer(testApp);
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const res = await fetch(
        `${started.baseUrl}/orders/${encodeURIComponent('postgres://u:route-secret@pg.internal:5432/db')}`,
      );
      expect(res.status).toBe(500);
      const logged = errSpy.mock.calls.flat().join(' ');
      expect(logged).toContain('[redacted]');
      expect(logged).not.toContain('reqid-secret');
      expect(logged).not.toContain('name-secret');
      expect(logged).not.toContain('route-secret');

      errSpy.mockClear();
      const resEq = await fetch(
        `${started.baseUrl}/orders/${encodeURIComponent('target=postgres://u:encoded-eq-secret@pg.internal:5432/db')}`,
      );
      expect(resEq.status).toBe(500);
      const loggedEq = errSpy.mock.calls.flat().join(' ');
      expect(loggedEq).toContain('[redacted]');
      expect(loggedEq).not.toContain('encoded-eq-secret');

      errSpy.mockClear();
      const resMixed = await fetch(
        `${started.baseUrl}/orders/postgres:%2F%2Fu:mixed-slash-secret@pg.internal:5432%2Fdb`,
      );
      expect(resMixed.status).toBe(500);
      const loggedMixed = errSpy.mock.calls.flat().join(' ');
      expect(loggedMixed).toContain('[redacted]');
      expect(loggedMixed).not.toContain('mixed-slash-secret');

      errSpy.mockClear();
      const resEncodedColon = await fetch(
        `${started.baseUrl}/orders/postgres%3A//u:colon-secret@pg.internal:5432%2Fdb`,
      );
      expect(resEncodedColon.status).toBe(500);
      const loggedColon = errSpy.mock.calls.flat().join(' ');
      expect(loggedColon).toContain('[redacted]');
      expect(loggedColon).not.toContain('colon-secret');

      errSpy.mockClear();
      const resPartialSlash = await fetch(
        `${started.baseUrl}/orders/postgres:/%2Fu:partial-slash-secret@pg.internal:5432%2Fdb`,
      );
      expect(resPartialSlash.status).toBe(500);
      const loggedPartial = errSpy.mock.calls.flat().join(' ');
      expect(loggedPartial).toContain('[redacted]');
      expect(loggedPartial).not.toContain('partial-slash-secret');

      errSpy.mockClear();
      const testAppUnderscore = express();
      testAppUnderscore.get('/underscore', () => {
        const err = new Error('boom');
        err.name = 'err_postgres://u:underscore-name-secret@pg.internal:5432/db';
        err.stack =
          'err_postgres://u:underscore-stack-secret@pg.internal:5432/db\n    at app.ts:1:1';
        throw err;
      });
      testAppUnderscore.use(errorHandler);
      const startedU = await startTestServer(testAppUnderscore);
      try {
        const resU = await fetch(`${startedU.baseUrl}/underscore`);
        expect(resU.status).toBe(500);
        const loggedU = errSpy.mock.calls.flat().join(' ');
        expect(loggedU).toContain('[redacted]');
        expect(loggedU).not.toContain('underscore-name-secret');
        expect(loggedU).not.toContain('underscore-stack-secret');
      } finally {
        await startedU.close();
      }
    } finally {
      errSpy.mockRestore();
      await started.close();
    }
  });
});
