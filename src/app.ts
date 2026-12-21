import express, { type Express } from 'express';
import { errorHandler, notFoundHandler } from './common/errors.js';
import { createAuthRouter, type AuthRouterDeps } from './modules/auth/auth.routes.js';
import { createEvalRouter, type EvalRouterDeps } from './modules/eval/eval.routes.js';

export interface AppDeps {
  auth?: AuthRouterDeps;
  eval?: EvalRouterDeps;
  evalHooksEnabled?: boolean;
}

export function createApp(deps: AppDeps = {}): Express {
  const app = express();
  app.disable('x-powered-by');

  // Mount /api/payments/webhook before express.json() so it receives raw bytes for HMAC verification.
  app.use(express.json({ limit: '100kb' }));

  app.get('/', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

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
