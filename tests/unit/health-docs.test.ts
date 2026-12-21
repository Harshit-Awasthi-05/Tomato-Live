import http from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { createApp, type AppDeps } from '../../src/app.js';
import { loadOpenApiSpec } from '../../src/common/openapi.js';

async function withAppServer(
  deps: AppDeps,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const app = createApp(deps);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (addr === null || typeof addr !== 'object') {
    throw new Error('Expected address');
  }
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  try {
    await fn(baseUrl);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  }
}

function collectRefs(node: unknown, out: string[] = []): string[] {
  if (node === null || typeof node !== 'object') {
    return out;
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      collectRefs(item, out);
    }
    return out;
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === '$ref' && typeof value === 'string') {
      out.push(value);
    } else {
      collectRefs(value, out);
    }
  }
  return out;
}

function resolvePointer(root: Record<string, unknown>, ref: string): unknown {
  if (!ref.startsWith('#/')) {
    return undefined;
  }
  const parts = ref.slice(2).split('/');
  let current: unknown = root;
  for (const part of parts) {
    if (
      current === null ||
      typeof current !== 'object' ||
      !(part in current)
    ) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

describe('health & docs (unit)', () => {
  it('returns 200 on GET /health when both checks pass without logging', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      await withAppServer(
        {
          health: {
            checkPg: async () => {},
            checkRedis: async () => {},
          },
        },
        async (baseUrl) => {
          const res = await fetch(`${baseUrl}/health`);
          expect(res.status).toBe(200);
          expect(await res.json()).toEqual({
            status: 'ok',
            checks: { postgres: 'ok', redis: 'ok' },
          });
        },
      );
      expect(errorSpy).not.toHaveBeenCalled();
      expect(logSpy).not.toHaveBeenCalled();
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it('returns 503 when PG or Redis fails and never leaks error details in body', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await withAppServer(
        {
          health: {
            checkPg: async () => {
              throw new Error('PG connection refused');
            },
            checkRedis: async () => {},
          },
        },
        async (baseUrl) => {
          const res = await fetch(`${baseUrl}/health`);
          expect(res.status).toBe(503);
          const text = await res.text();
          expect(text).not.toContain('PG connection refused');
          expect(JSON.parse(text)).toEqual({
            status: 'error',
            checks: { postgres: 'error', redis: 'ok' },
          });
        },
      );

      await withAppServer(
        {
          health: {
            checkPg: async () => {},
            checkRedis: async () => {
              throw new Error('Redis down');
            },
          },
        },
        async (baseUrl) => {
          const res = await fetch(`${baseUrl}/health`);
          expect(res.status).toBe(503);
          expect(await res.json()).toEqual({
            status: 'error',
            checks: { postgres: 'ok', redis: 'error' },
          });
        },
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('returns 503 within 3 seconds when a check hangs forever', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await withAppServer(
        {
          health: {
            checkPg: () => new Promise<void>(() => {}),
            checkRedis: async () => {},
          },
        },
        async (baseUrl) => {
          const start = Date.now();
          const res = await fetch(`${baseUrl}/health`);
          const elapsed = Date.now() - start;
          expect(res.status).toBe(503);
          expect(elapsed).toBeLessThan(3000);
          expect(await res.json()).toEqual({
            status: 'error',
            checks: { postgres: 'error', redis: 'ok' },
          });
        },
      );
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('serves Swagger UI on GET /docs/ and GET /docs/swagger-ui.css', async () => {
    await withAppServer(
      {
        health: {
          checkPg: async () => {},
          checkRedis: async () => {},
        },
      },
      async (baseUrl) => {
        const htmlRes = await fetch(`${baseUrl}/docs/`);
        expect(htmlRes.status).toBe(200);
        const html = await htmlRes.text();
        expect(html).toContain('Swagger UI');

        const cssRes = await fetch(`${baseUrl}/docs/swagger-ui.css`);
        expect(cssRes.status).toBe(200);
      },
    );
  });

  it('loads docs/openapi.yaml from project root and resolves all $ref pointers', () => {
    const spec = loadOpenApiSpec();
    expect(spec.openapi).toBe('3.0.3');
    const refs = collectRefs(spec);
    expect(refs.length).toBeGreaterThan(0);
    for (const ref of refs) {
      expect(resolvePointer(spec, ref)).toBeDefined();
    }
  });
});
