import type { Pool, PoolClient } from 'pg';
import { AppError, ERROR_CODES } from '../../common/errors.js';
import { pool as defaultPool } from '../../db/pg.js';
import {
  mapOrderRow,
  type OrderDto,
  type OrderRow,
} from '../orders/orders.repo.js';

export interface ProcessPaymentWebhookParams {
  eventId: string;
  orderId: string;
  amount: number;
}

export interface ProcessPaymentWebhookResult {
  changed: boolean;
  order: OrderDto | null;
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

export async function processPaymentWebhookEvent(
  params: ProcessPaymentWebhookParams,
  targetPool: Pool = defaultPool,
): Promise<ProcessPaymentWebhookResult> {
  return runInTransaction(targetPool, async (client) => {
    const orderRes = await client.query<OrderRow>(
      'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
      [params.orderId],
    );
    const order = orderRes.rows[0];
    if (!order) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Order not found');
    }

    const eventInsert = await client.query<{ id: string }>(
      `INSERT INTO webhook_events (id, order_id)
       VALUES ($1, $2)
       ON CONFLICT (id) DO NOTHING
       RETURNING id`,
      [params.eventId, params.orderId],
    );
    if (eventInsert.rowCount === 0) {
      return { changed: false, order: null };
    }

    if (params.amount !== order.total) {
      throw new AppError(
        422,
        ERROR_CODES.UNPROCESSABLE_ENTITY,
        'Payment amount does not match order total',
      );
    }

    if (order.status === 'CANCELLED') {
      if (order.payment_status !== 'REFUND_REQUIRED') {
        const updatedRes = await client.query<OrderRow>(
          `UPDATE orders
           SET payment_status = 'REFUND_REQUIRED', version = version + 1
           WHERE id = $1
           RETURNING *`,
          [order.id],
        );
        const updated = updatedRes.rows[0];
        if (!updated) {
          throw new Error('Failed to mark cancelled order as REFUND_REQUIRED');
        }
        return { changed: true, order: mapOrderRow(updated) };
      }
      return { changed: false, order: null };
    }

    if (order.payment_status === 'PENDING') {
      const updatedRes = await client.query<OrderRow>(
        `UPDATE orders
         SET payment_status = 'PAID', paid_at = now(), version = version + 1
         WHERE id = $1
         RETURNING *`,
        [order.id],
      );
      const updated = updatedRes.rows[0];
      if (!updated) {
        throw new Error('Failed to mark order as PAID');
      }
      return { changed: true, order: mapOrderRow(updated) };
    }

    return { changed: false, order: null };
  });
}
