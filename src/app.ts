import express, { type Express } from 'express';
import swaggerUi from 'swagger-ui-express';
import { errorHandler, notFoundHandler } from './common/errors.js';
import { createHealthRouter, type HealthDeps } from './common/health.js';
import { loadOpenApiSpec } from './common/openapi.js';
import { createAuthRouter, type AuthRouterDeps } from './modules/auth/auth.routes.js';
import { createEvalRouter, type EvalRouterDeps } from './modules/eval/eval.routes.js';

export interface AppDeps {
  auth?: AuthRouterDeps;
  eval?: EvalRouterDeps;
  evalHooksEnabled?: boolean;
  health?: HealthDeps;
}

export function createApp(deps: AppDeps = {}): Express {
  const app = express();
  app.disable('x-powered-by');
  // Trust the first proxy hop (e.g. Render) so req.ip reflects the client IP.
  app.set('trust proxy', 1);

  // Mount /api/payments/webhook before express.json() so it receives raw bytes for HMAC verification.
  app.use(express.json({ limit: '100kb' }));

  app.use('/health', createHealthRouter(deps.health));

  const openApiSpec = loadOpenApiSpec();
  app.use('/docs', swaggerUi.serve, swaggerUi.setup(openApiSpec));

  app.use('/api/auth', createAuthRouter(deps.auth));

  const evalEnabled =
    deps.evalHooksEnabled ?? process.env.EVAL_HOOKS_ENABLED === 'true';
  if (evalEnabled) {
    app.use('/api/eval', createEvalRouter(deps.eval));
  }

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
