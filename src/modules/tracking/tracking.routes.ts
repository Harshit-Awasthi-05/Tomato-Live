import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../../common/auth.js';
import { streamOrderTracking, type TrackingDeps } from './tracking.service.js';

const orderIdSchema = z.string().uuid('Invalid order id');

export function createTrackingRouter(deps: TrackingDeps = {}): Router {
  const router = Router();

  router.get('/:id/track', requireAuth, async (req, res) => {
    const orderId = orderIdSchema.parse(req.params.id);
    await streamOrderTracking(orderId, req.user!, req, res, deps);
  });

  return router;
}
