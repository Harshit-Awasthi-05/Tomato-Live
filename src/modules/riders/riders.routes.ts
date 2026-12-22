import { Router } from 'express';
import { z } from 'zod';
import { requireAuth, requireRole } from '../../common/auth.js';
import { AppError, ERROR_CODES } from '../../common/errors.js';
import {
  recordRiderLocation,
  type RidersServiceDeps,
} from './riders.service.js';

const REDIS_GEO_MAX_LAT = 85.05112878;

const riderIdSchema = z.string().uuid('Invalid rider id');

const locationBodySchema = z.object({
  lat: z.number().finite().min(-REDIS_GEO_MAX_LAT).max(REDIS_GEO_MAX_LAT),
  lng: z.number().finite().min(-180).max(180),
});

export function createRidersRouter(deps: RidersServiceDeps = {}): Router {
  const router = Router();

  router.post(
    '/:id/location',
    requireAuth,
    requireRole('rider'),
    async (req, res) => {
      const riderId = riderIdSchema.parse(req.params.id);
      if (req.user!.id !== riderId) {
        throw new AppError(
          403,
          ERROR_CODES.FORBIDDEN,
          'Cannot update another rider location',
        );
      }

      const body = locationBodySchema.parse(req.body);
      await recordRiderLocation(riderId, body.lat, body.lng, deps);
      res.status(204).send();
    },
  );

  return router;
}
