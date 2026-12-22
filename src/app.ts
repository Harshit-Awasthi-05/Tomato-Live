import express, { type Express } from 'express';
import swaggerUi from 'swagger-ui-express';
import { errorHandler, notFoundHandler } from './common/errors.js';
import { createHealthRouter, type HealthDeps } from './common/health.js';
import { loadOpenApiSpec } from './common/openapi.js';
import { createAuthRouter, type AuthRouterDeps } from './modules/auth/auth.routes.js';
import { createEvalRouter, type EvalRouterDeps } from './modules/eval/eval.routes.js';
import { createOrdersRouter, type OrdersRouterDeps } from './modules/orders/orders.routes.js';

export interface AppDeps {
  auth?: AuthRouterDeps;
  eval?: EvalRouterDeps;
  orders?: OrdersRouterDeps;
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

  
  app.use(express.json({ limit: '100kb' }));

  app.use('/health', createHealthRouter(deps.health));

  const openApiSpec = loadOpenApiSpec();
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  app.use('/api/auth', createAuthRouter(deps.auth));
  app.use('/api/orders', createOrdersRouter(deps.orders));

  const evalEnabled =
    deps.evalHooksEnabled ?? process.env.EVAL_HOOKS_ENABLED === 'true';
  if (evalEnabled) {
    app.use('/api/eval', createEvalRouter(deps.eval));
  }

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
