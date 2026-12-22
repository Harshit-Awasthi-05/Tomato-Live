import express, { Router } from 'express';
import {
  handlePaymentWebhook,
  type PaymentWebhookDeps,
} from './payments.service.js';

export function createPaymentsRouter(deps: PaymentWebhookDeps = {}): Router {
  const router = Router();

  router.post(
    '/webhook',
    express.raw({ type: '*/*', limit: '100kb' }),
    async (req, res) => {
      const rawBody = Buffer.isBuffer(req.body)
        ? req.body
        : Buffer.alloc(0);
      const signature = req.header('X-Signature');
      const result = await handlePaymentWebhook(signature, rawBody, deps);
      res.status(200).json(result);
    },
  );

  return router;
}
