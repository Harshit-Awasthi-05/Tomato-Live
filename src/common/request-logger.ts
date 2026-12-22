import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

declare module 'express-serve-static-core' {
  interface Request {
    id?: string;
  }
}

const NOISY_SUCCESS_ROUTES = new Set([
  'GET /health',
  'POST /api/riders/:id/location',
  'GET /api/riders/:id/offers',
]);

function resolveRouteTemplate(req: Request): string {
  const routeObj = req.route as { path?: unknown } | undefined;
  if (!routeObj || routeObj.path === undefined) {
    return 'unmatched';
  }
  const raw = `${req.baseUrl ?? ''}${String(routeObj.path)}`;
  if (raw.length > 1 && raw.endsWith('/')) {
    return raw.slice(0, -1);
  }
  return raw || '/';
}

export function requestLogger(
  req: Request,
  res: Response,
  next: NextFunction,
): void {
  const requestId =
    typeof req.id === 'string' && req.id.length > 0 ? req.id : randomUUID();
  req.id = requestId;
  const startMs = Date.now();

  res.once('close', () => {
    const template = resolveRouteTemplate(req);
    const route = `${req.method} ${template}`;
    const status = res.statusCode;

    if (status < 400 && NOISY_SUCCESS_ROUTES.has(route)) {
      return;
    }

    console.info(
      JSON.stringify({
        ts: new Date().toISOString(),
        level: 'info',
        request_id: requestId,
        route,
        status,
        duration_ms: Math.max(0, Date.now() - startMs),
      }),
    );
  });

  next();
}
