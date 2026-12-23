import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { describe, expect, it, vi } from 'vitest';
import {
  AppError,
  ERROR_CODES,
  errorHandler,
  notFoundHandler,
} from '../../src/common/errors.js';
import { requestLogger } from '../../src/common/request-logger.js';

async function startServer(app: express.Express): Promise<{
  baseUrl: string;
  close: () => Promise<void>;
}> {
  const server: Server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

describe('requestLogger', () => {
  it('logs route template, request_id, status, duration_ms, unmatched routes, and suppresses noisy 2xx routes', async () => {
    const app = express();
    app.use(requestLogger);

    const healthRouter = express.Router();
    healthRouter.get('/', (_req, res) => res.status(200).json({ status: 'ok' }));
    app.use('/health', healthRouter);

    const ridersRouter = express.Router();
    ridersRouter.post('/:id/location', (_req, res) => res.status(204).end());
    ridersRouter.get('/:id/offers', (_req, res) =>
      res.status(200).json({ offers: [] }),
    );
    app.use('/api/riders', ridersRouter);

    const ordersRouter = express.Router();
    ordersRouter.get('/:id', (_req, res) => res.status(200).json({ ok: true }));
    app.use('/api/orders', ordersRouter);

    app.use(notFoundHandler);
    app.use(errorHandler);

    const started = await startServer(app);
    const logs: Array<Record<string, unknown>> = [];
    const infoSpy = vi
      .spyOn(console, 'info')
      .mockImplementation((...args: unknown[]) => {
        for (const a of args) {
          if (typeof a === 'string' && a.startsWith('{')) {
            logs.push(JSON.parse(a) as Record<string, unknown>);
          }
        }
      });

    try {
      // Noisy 2xx routes are suppressed
      await fetch(`${started.baseUrl}/health`);
      await fetch(`${started.baseUrl}/api/riders/123/location`, {
        method: 'POST',
      });
      await fetch(`${started.baseUrl}/api/riders/123/offers`);
      expect(logs).toHaveLength(0);

      // Matched parameterized route logs template, not raw id
      await fetch(`${started.baseUrl}/api/orders/abc-123-secret?token=xyz`);
      expect(logs).toHaveLength(1);
      expect(logs[0]).toMatchObject({
        level: 'info',
        route: 'GET /api/orders/:id',
        status: 200,
      });
      expect(typeof logs[0]?.request_id).toBe('string');
      expect(typeof logs[0]?.duration_ms).toBe('number');
      expect(JSON.stringify(logs[0])).not.toContain('abc-123-secret');
      expect(JSON.stringify(logs[0])).not.toContain('xyz');

      // Unknown route logs "unmatched"
      await fetch(`${started.baseUrl}/does-not-exist`);
      expect(logs).toHaveLength(2);
      expect(logs[1]).toMatchObject({
        level: 'info',
        route: 'GET unmatched',
        status: 404,
      });
    } finally {
      infoSpy.mockRestore();
      await started.close();
    }
  });

  it('logs full mounted route template for 400, 403, 409, and 500 errors without leaking ids or query strings', async () => {
    const app = express();
    app.use(requestLogger);

    const ridersRouter = express.Router();
    ridersRouter.post('/:id/location', () => {
      throw new AppError(400, ERROR_CODES.VALIDATION_ERROR, 'Bad coords');
    });
    ridersRouter.get('/:id/offers', () => {
      throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Forbidden');
    });
    app.use('/api/riders', ridersRouter);

    const ordersRouter = express.Router();
    ordersRouter.post('/:id/status', () => {
      throw new AppError(409, ERROR_CODES.ILLEGAL_TRANSITION, 'Illegal');
    });
    ordersRouter.get('/:id', () => {
      throw new Error('boom');
    });
    app.use('/api/orders', ordersRouter);

    app.use(notFoundHandler);
    app.use(errorHandler);

    const started = await startServer(app);
    const logs: Array<Record<string, unknown>> = [];
    const infoSpy = vi
      .spyOn(console, 'info')
      .mockImplementation((...args: unknown[]) => {
        for (const a of args) {
          if (typeof a === 'string' && a.startsWith('{')) {
            logs.push(JSON.parse(a) as Record<string, unknown>);
          }
        }
      });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    try {
      await fetch(
        `${started.baseUrl}/api/riders/secret-rider-1/location?token=abc`,
        { method: 'POST' },
      );
      await fetch(
        `${started.baseUrl}/api/riders/secret-rider-2/offers?token=def`,
      );
      await fetch(
        `${started.baseUrl}/api/orders/secret-order-3/status?token=ghi`,
        { method: 'POST' },
      );
      await fetch(`${started.baseUrl}/api/orders/secret-order-4?token=jkl`);

      expect(logs).toHaveLength(4);
      expect(logs[0]).toMatchObject({
        route: 'POST /api/riders/:id/location',
        status: 400,
      });
      expect(logs[1]).toMatchObject({
        route: 'GET /api/riders/:id/offers',
        status: 403,
      });
      expect(logs[2]).toMatchObject({
        route: 'POST /api/orders/:id/status',
        status: 409,
      });
      expect(logs[3]).toMatchObject({
        route: 'GET /api/orders/:id',
        status: 500,
      });

      const serialized = JSON.stringify(logs);
      expect(serialized).not.toContain('secret-rider');
      expect(serialized).not.toContain('secret-order');
      expect(serialized).not.toContain('token=');
    } finally {
      errSpy.mockRestore();
      infoSpy.mockRestore();
      await started.close();
    }
  });
});
