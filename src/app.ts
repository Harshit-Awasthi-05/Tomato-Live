import express, { type Express } from 'express';
import { errorHandler, notFoundHandler } from './common/errors.js';

export function createApp(): Express {
  const app = express();
  app.disable('x-powered-by');

  // Mount /api/payments/webhook before express.json() so it receives raw bytes for HMAC verification.
  app.use(express.json({ limit: '100kb' }));

  app.get('/', (_req, res) => {
    res.status(200).json({ status: 'ok' });
  });

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
