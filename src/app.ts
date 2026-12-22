import express, { type Express } from 'express';
import swaggerUi from 'swagger-ui-express';
import { errorHandler, notFoundHandler } from './common/errors.js';
import { createHealthRouter, type HealthDeps } from './common/health.js';
import { loadOpenApiSpec } from './common/openapi.js';
import { requestLogger } from './common/request-logger.js';
import { createAuthRouter, type AuthRouterDeps } from './modules/auth/auth.routes.js';
import { createDispatchRouter } from './modules/dispatch/dispatch.routes.js';
import type { DispatchDeps } from './modules/dispatch/dispatch.service.js';
import { createEvalRouter, type EvalRouterDeps } from './modules/eval/eval.routes.js';
import { createOrdersRouter, type OrdersRouterDeps } from './modules/orders/orders.routes.js';
import { createPaymentsRouter } from './modules/payments/payments.routes.js';
import type { PaymentWebhookDeps } from './modules/payments/payments.service.js';
import { createRidersRouter } from './modules/riders/riders.routes.js';
import type { RidersServiceDeps } from './modules/riders/riders.service.js';
import {
  createAdminRouter,
  createSupportRouter,
} from './modules/support/support.routes.js';
import type { SupportDeps } from './modules/support/support.service.js';
import { createTrackingRouter } from './modules/tracking/tracking.routes.js';
import type { TrackingDeps } from './modules/tracking/tracking.service.js';

export interface AppDeps {
  auth?: AuthRouterDeps;
  eval?: EvalRouterDeps;
  orders?: OrdersRouterDeps;
  payments?: PaymentWebhookDeps;
  riders?: RidersServiceDeps;
  dispatch?: DispatchDeps;
  tracking?: TrackingDeps;
  support?: SupportDeps;
  evalHooksEnabled?: boolean;
  trustProxy?: boolean;
  health?: HealthDeps;
}

export function createApp(deps: AppDeps = {}): Express {
  const app = express();
  app.disable('x-powered-by');
  // Trust the first proxy hop only when deployed behind a reverse proxy (e.g. Render).
  const trustProxy = deps.trustProxy ?? process.env.TRUST_PROXY === 'true';
  if (trustProxy) {
    app.set('trust proxy', 1);
  }

  // Log every request (including dropped SSE streams) before webhook raw parser and express.json().
  app.use(requestLogger);

  // Mount /api/payments/webhook before express.json() so it receives raw bytes for HMAC verification.
  app.use('/api/payments', createPaymentsRouter(deps.payments));

  app.use(express.json({ limit: '100kb' }));

  app.use('/health', createHealthRouter(deps.health));

  const openApiSpec = loadOpenApiSpec();
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  app.use('/api/auth', createAuthRouter(deps.auth));
  app.use('/api/orders', createOrdersRouter(deps.orders));
  app.use('/api/orders', createTrackingRouter(deps.tracking));
  app.use('/api/riders', createRidersRouter(deps.riders));
  app.use('/api/riders', createDispatchRouter(deps.dispatch));
  app.use('/api/support', createSupportRouter(deps.support));
  app.use('/api/admin', createAdminRouter(deps.support));

  const evalEnabled =
    deps.evalHooksEnabled ?? process.env.EVAL_HOOKS_ENABLED === 'true';
  if (evalEnabled) {
    app.use('/api/eval', createEvalRouter(deps.eval));
  }

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
