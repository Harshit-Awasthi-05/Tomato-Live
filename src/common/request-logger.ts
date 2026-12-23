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
  const routePath = String(routeObj.path);
  let baseUrl = req.baseUrl ?? '';

  // Express resets req.baseUrl to '' when an error bubbles out of a mounted router;
  // recover only the static mount prefix without ever logging parameter values or query strings.
  if (!baseUrl && typeof req.originalUrl === 'string') {
    const cleanPath = req.originalUrl.split('?')[0] ?? '';
    const originalSegments = cleanPath.split('/').filter(Boolean);
    const routeSegments = routePath.split('/').filter(Boolean);
    if (
      routeSegments.length <= originalSegments.length &&
      !routeSegments.some((s) => s.startsWith('*'))
    ) {
      const prefixSegments = originalSegments.slice(
        0,
        originalSegments.length - routeSegments.length,
      );
      baseUrl = prefixSegments.length > 0 ? `/${prefixSegments.join('/')}` : '';
    }
  }

  const raw = `${baseUrl}${routePath}`;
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
