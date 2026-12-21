import { Router } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { pool as defaultPool } from '../../db/pg.js';
import { createEvalActors } from './eval.service.js';

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(1000).default(0),
  restaurants: z.number().int().min(0).max(100).default(0),
  customers: z.number().int().min(0).max(1000).default(0),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(20).default(2),
});

export interface EvalRouterDeps {
  pool?: Pool;
}

export function createEvalRouter(deps: EvalRouterDeps = {}): Router {
  const router = Router();
  const targetPool = deps.pool ?? defaultPool;

  router.post('/actors', async (req, res) => {
    const parsed = evalActorsSchema.parse(req.body);
    const result = await createEvalActors(parsed, targetPool);
    res.status(200).json(result);
  });

  return router;
}
