import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from '../../common/auth.js';
import { AppError, ERROR_CODES } from '../../common/errors.js';
import {
  acceptOffer,
  getRiderOffers,
  type DispatchDeps,
} from './dispatch.service.js';

const uuidSchema = z.string().uuid('Invalid identifier');

export function createDispatchRouter(deps: DispatchDeps = {}): Router {
  const router = Router();

  router.get(
    '/:id/offers',
    requireAuth,
    requireRole('rider'),
    async (req, res) => {
      const riderId = uuidSchema.parse(req.params.id);
      if (req.user!.id !== riderId) {
        throw new AppError(
          403,
          ERROR_CODES.FORBIDDEN,
          'Cannot view another rider offers',
        );
      }

      const offers = await getRiderOffers(riderId, deps);
      res.status(200).json({ offers });
    },
  );

  router.post(
    '/:id/offers/:offerId/accept',
    requireAuth,
    requireRole('rider'),
    async (req, res) => {
      const riderId = uuidSchema.parse(req.params.id);
      const offerId = uuidSchema.parse(req.params.offerId);
      if (req.user!.id !== riderId) {
        throw new AppError(
          403,
          ERROR_CODES.FORBIDDEN,
          'Cannot accept another rider offer',
        );
      }

      const order = await acceptOffer(riderId, offerId, deps);
      res.status(200).json(order);
    },
  );

  return router;
}
