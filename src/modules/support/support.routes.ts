import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from '../../common/auth.js';
import {
  askSupport,
  listAdminDelays,
  type SupportDeps,
} from './support.service.js';

const askSupportBodySchema = z.object({
  question: z.string().trim().min(1).max(500),
  order_id: z.string().uuid().optional(),
});

export function createSupportRouter(deps: SupportDeps = {}): Router {
  const router = Router();

  router.post(
    '/ask',
    requireAuth,
    requireRole('customer'),
    async (req, res) => {
      const body = askSupportBodySchema.parse(req.body);
      const result = await askSupport(req.user!.id, body, deps);
      res.status(200).json(result);
    },
  );

  return router;
}

export function createAdminRouter(deps: SupportDeps = {}): Router {
  const router = Router();

  router.get('/delays', requireAuth, requireRole('admin'), async (_req, res) => {
    const result = await listAdminDelays(deps);
    res.status(200).json(result);
  });

  return router;
}
