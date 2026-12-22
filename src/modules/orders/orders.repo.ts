import type { Pool, PoolClient } from 'pg';
import type { AuthUser } from '../../common/auth.js';
import { AppError, ERROR_CODES } from '../../common/errors.js';
import { pool as defaultPool } from '../../db/pg.js';
import {
  validateOrderTransition,
  type OrderStatus,
  type PaymentStatus,
  type StatusTimestampColumn,
} from './orders.state-machine.js';

export interface OrderItem {
  name: string;
  qty: number;
  price: number;
}

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  total: number;
  items: OrderItem[];
  drop_lat: number;
  drop_lng: number;
  idempotency_key: string;
  request_hash: string;
  version: number;
  created_at: Date;
}

export interface OrderDto {
  id: string;
  status: OrderStatus;
  total: number;
  payment_status: PaymentStatus;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  items: OrderItem[];
  drop: { lat: number; lng: number };
  created_at: string;
}

export function mapOrderRow(row: OrderRow): OrderDto {
  return {
    id: row.id,
    status: row.status,
    total: row.total,
    payment_status: row.payment_status,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    items: row.items,
    drop: { lat: row.drop_lat, lng: row.drop_lng },
    created_at: row.created_at.toISOString(),
  };
}

async function runInTransaction<T>(
  targetPool: Pool,
  fn: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await targetPool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

export interface CreateOrderRepoParams {
  customerId: string;
  restaurantId: string;
  items: OrderItem[];
  total: number;
  drop?: { lat: number; lng: number } | undefined;
  idempotencyKey: string;
  requestHash: string;
}

export async function createOrderIdempotent(
  params: CreateOrderRepoParams,
  targetPool: Pool = defaultPool,
): Promise<OrderRow> {
  return runInTransaction(targetPool, async (client) => {
    const restRes = await client.query<{ user_id: string }>(
      'SELECT user_id FROM restaurants WHERE user_id = $1',
      [params.restaurantId],
    );
    if (restRes.rowCount === 0) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Restaurant not found');
    }

    let dropLat = params.drop?.lat;
    let dropLng = params.drop?.lng;
    if (dropLat === undefined || dropLng === undefined) {
      const custRes = await client.query<{ lat: number; lng: number }>(
        'SELECT lat, lng FROM customers WHERE user_id = $1',
        [params.customerId],
      );
      const cust = custRes.rows[0];
      if (!cust) {
        throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Customer not found');
      }
      dropLat = cust.lat;
      dropLng = cust.lng;
    }

    const insertRes = await client.query<OrderRow>(
      `INSERT INTO orders (
         customer_id, restaurant_id, status, payment_status,
         total, items, drop_lat, drop_lng, idempotency_key, request_hash
       )
       VALUES ($1, $2, 'PLACED', 'PENDING', $3, $4::jsonb, $5, $6, $7, $8)
       ON CONFLICT (customer_id, idempotency_key) DO NOTHING
       RETURNING *`,
      [
        params.customerId,
        params.restaurantId,
        params.total,
        JSON.stringify(params.items),
        dropLat,
        dropLng,
        params.idempotencyKey,
        params.requestHash,
      ],
    );

    if (insertRes.rows[0]) {
      return insertRes.rows[0];
    }

    const existingRes = await client.query<OrderRow>(
      'SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2',
      [params.customerId, params.idempotencyKey],
    );
    const existing = existingRes.rows[0];
    if (!existing) {
      throw new Error('Failed to load existing idempotent order');
    }

    if (existing.request_hash !== params.requestHash) {
      throw new AppError(
        409,
        ERROR_CODES.IDEMPOTENCY_KEY_REUSED,
        'Idempotency-Key reused with a different request body',
      );
    }

    return existing;
  });
}

export async function findOrderById(
  orderId: string,
  targetPool: Pool = defaultPool,
): Promise<OrderRow | null> {
  const res = await targetPool.query<OrderRow>(
    'SELECT * FROM orders WHERE id = $1',
    [orderId],
  );
  return res.rows[0] ?? null;
}

const TIMESTAMP_UPDATE_SQL: Record<StatusTimestampColumn, string> = {
  accepted_at: `UPDATE orders SET status = $2, payment_status = $3, accepted_at = now(), version = version + 1 WHERE id = $1 RETURNING *`,
  ready_at: `UPDATE orders SET status = $2, payment_status = $3, ready_at = now(), version = version + 1 WHERE id = $1 RETURNING *`,
  picked_up_at: `UPDATE orders SET status = $2, payment_status = $3, picked_up_at = now(), version = version + 1 WHERE id = $1 RETURNING *`,
  delivered_at: `UPDATE orders SET status = $2, payment_status = $3, delivered_at = now(), version = version + 1 WHERE id = $1 RETURNING *`,
  cancelled_at: `UPDATE orders SET status = $2, payment_status = $3, cancelled_at = now(), version = version + 1 WHERE id = $1 RETURNING *`,
};

export interface TransitionOrderResult {
  previousStatus: OrderStatus;
  order: OrderRow;
}

export async function transitionOrderStatus(
  orderId: string,
  actor: AuthUser,
  targetStatus: OrderStatus,
  targetPool: Pool = defaultPool,
): Promise<TransitionOrderResult> {
  return runInTransaction(targetPool, async (client) => {
    const orderRes = await client.query<OrderRow>(
      'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
      [orderId],
    );
    const order = orderRes.rows[0];
    if (!order) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Order not found');
    }

    const rule = validateOrderTransition(actor, order, targetStatus);

    if (rule.releasesRiderCapacity && order.rider_id !== null) {
      // Lock order first, then rider to prevent deadlocks.
      await client.query(
        'SELECT user_id FROM riders WHERE user_id = $1 FOR UPDATE',
        [order.rider_id],
      );
      const releaseRes = await client.query(
        'UPDATE riders SET active_load = active_load - 1 WHERE user_id = $1 AND active_load > 0',
        [order.rider_id],
      );
      if (releaseRes.rowCount !== 1) {
        console.error(
          `Failed to decrement active_load for rider ${order.rider_id} on order ${order.id}`,
        );
        throw new AppError(
          500,
          ERROR_CODES.INTERNAL_ERROR,
          'Internal server error',
        );
      }
    }

    if (targetStatus === 'CANCELLED') {
      await client.query(
        `UPDATE offers SET status = 'CANCELLED' WHERE order_id = $1 AND status = 'PENDING'`,
        [order.id],
      );
    }

    const nextPaymentStatus: PaymentStatus =
      targetStatus === 'CANCELLED' && order.payment_status === 'PAID'
        ? 'REFUND_REQUIRED'
        : order.payment_status;

    const updateSql = TIMESTAMP_UPDATE_SQL[rule.timestampColumn];
    const updatedRes = await client.query<OrderRow>(updateSql, [
      order.id,
      targetStatus,
      nextPaymentStatus,
    ]);
    const updated = updatedRes.rows[0];
    if (!updated) {
      throw new Error('Failed to update order status');
    }

    return {
      previousStatus: order.status,
      order: updated,
    };
  });
}
