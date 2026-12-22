import { Router } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { requireAuth, requireRole } from '../../common/auth.js';
import { AppError, ERROR_CODES } from '../../common/errors.js';
import { pool as defaultPool } from '../../db/pg.js';
import {
  changeOrderStatus,
  createOrder,
  getOrder,
  type OrderStatusChangedHook,
} from './orders.service.js';
import { ORDER_STATUSES } from './orders.state-machine.js';

const PG_INT4_MAX = 2_147_483_647;

const orderIdSchema = z.string().uuid('Invalid order id');

const orderItemSchema = z.object({
  name: z
    .string()
    .refine((val) => val.trim().length > 0, 'Item name is required')
    .refine((val) => val.length <= 200, 'Item name must be at most 200 chars'),
  qty: z.number().int().min(1).max(100_000),
  price: z.number().int().min(1).max(PG_INT4_MAX),
});

const createOrderSchema = z.object({
  restaurant_id: z.string().uuid('Invalid restaurant_id'),
  items: z.array(orderItemSchema).min(1).max(50),
  drop: z
    .object({
      lat: z.number().min(-90).max(90),
      lng: z.number().min(-180).max(180),
    })
    .optional(),
});

const statusBodySchema = z.object({
  status: z.enum(ORDER_STATUSES),
});

export interface OrdersRouterDeps {
  pool?: Pool;
  onOrderStatusChanged?: OrderStatusChangedHook;
}

export function createOrdersRouter(deps: OrdersRouterDeps = {}): Router {
  const router = Router();
  const targetPool = deps.pool ?? defaultPool;

  router.post(
    '/',
    requireAuth,
    requireRole('customer'),
    async (req, res) => {
      const rawKey = req.header('Idempotency-Key');
      if (
        rawKey === undefined ||
        rawKey.length === 0 ||
        rawKey.trim().length === 0 ||
        rawKey.length > 255
      ) {
        throw new AppError(
          400,
          ERROR_CODES.VALIDATION_ERROR,
          'Idempotency-Key header must be 1 to 255 non-whitespace characters',
        );
      }

      const parsed = createOrderSchema.parse(req.body);

      let total = 0;
      for (const item of parsed.items) {
        const lineTotal = item.qty * item.price;
        if (!Number.isSafeInteger(lineTotal) || lineTotal > PG_INT4_MAX) {
          throw new AppError(
            400,
            ERROR_CODES.VALIDATION_ERROR,
            'Order total exceeds maximum allowed value',
          );
        }
        total += lineTotal;
        if (!Number.isSafeInteger(total) || total > PG_INT4_MAX) {
          throw new AppError(
            400,
            ERROR_CODES.VALIDATION_ERROR,
            'Order total exceeds maximum allowed value',
          );
        }
      }

      const order = await createOrder(
        req.user!.id,
        rawKey,
        parsed,
        total,
        targetPool,
      );
      res.status(201).json(order);
    },
  );

  router.get('/:id', requireAuth, async (req, res) => {
    const orderId = orderIdSchema.parse(req.params.id);
    const order = await getOrder(orderId, req.user!, targetPool);
    res.status(200).json(order);
  });

  router.post('/:id/status', requireAuth, async (req, res) => {
    const orderId = orderIdSchema.parse(req.params.id);
    const body = statusBodySchema.parse(req.body);
    const order = await changeOrderStatus(
      orderId,
      req.user!,
      body.status,
      targetPool,
      deps.onOrderStatusChanged,
    );
    res.status(200).json(order);
  });

  return router;
}
