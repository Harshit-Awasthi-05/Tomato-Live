import type { Pool, PoolClient } from 'pg';
import { AppError, ERROR_CODES } from '../../common/errors.js';
import { pool as defaultPool } from '../../db/pg.js';
import {
  mapOrderRow,
  type OrderDto,
  type OrderRow,
} from '../orders/orders.repo.js';

export interface CreatedOffer {
  id: string;
  order_id: string;
  rider_id: string;
  expires_at: Date;
}

export interface RiderOfferSummary {
  offer_id: string;
  order_id: string;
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

export async function getOrderRestaurantCoords(
  orderId: string,
  targetPool: Pool = defaultPool,
): Promise<{ lat: number; lng: number } | null> {
  const res = await targetPool.query<{ lat: number; lng: number }>(
    `SELECT r.lat, r.lng
     FROM orders o
     JOIN restaurants r ON r.user_id = o.restaurant_id
     WHERE o.id = $1 AND o.status = 'READY' AND o.rider_id IS NULL`,
    [orderId],
  );
  return res.rows[0] ?? null;
}

export async function createOfferTx(
  orderId: string,
  candidateRiderIds: string[],
  targetPool: Pool = defaultPool,
): Promise<CreatedOffer | null> {
  if (candidateRiderIds.length === 0) {
    return null;
  }

  return runInTransaction(targetPool, async (client) => {
    const orderRes = await client.query<{
      id: string;
      status: string;
      rider_id: string | null;
    }>('SELECT id, status, rider_id FROM orders WHERE id = $1 FOR UPDATE', [
      orderId,
    ]);
    const order = orderRes.rows[0];
    if (!order || order.status !== 'READY' || order.rider_id !== null) {
      return null;
    }

    const pendingRes = await client.query(
      `SELECT 1 FROM offers WHERE order_id = $1 AND status = 'PENDING' LIMIT 1`,
      [orderId],
    );
    if ((pendingRes.rowCount ?? 0) > 0) {
      return null;
    }

    const recentRes = await client.query<{ rider_id: string }>(
      `SELECT rider_id FROM offers
       WHERE order_id = $1 AND created_at > clock_timestamp() - interval '2 minutes'`,
      [orderId],
    );
    const recentlyOffered = new Set(recentRes.rows.map((r) => r.rider_id));

    for (const riderId of candidateRiderIds) {
      if (recentlyOffered.has(riderId)) {
        continue;
      }

      const riderRes = await client.query<{
        capacity: number;
        active_load: number;
      }>(
        'SELECT capacity, active_load FROM riders WHERE user_id = $1 FOR UPDATE SKIP LOCKED',
        [riderId],
      );
      const rider = riderRes.rows[0];
      if (!rider) {
        continue;
      }

      const riderPendingRes = await client.query<{ pending: number }>(
        `SELECT count(*)::int AS pending FROM offers
         WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp()`,
        [riderId],
      );
      const pending = riderPendingRes.rows[0]?.pending ?? 0;

      if (rider.active_load + pending < rider.capacity) {
        const insertRes = await client.query<CreatedOffer>(
          `INSERT INTO offers (order_id, rider_id, status, expires_at)
           VALUES ($1, $2, 'PENDING', clock_timestamp() + interval '30 seconds')
           RETURNING id, order_id, rider_id, expires_at`,
          [orderId, riderId],
        );
        return insertRes.rows[0] ?? null;
      }
    }

    return null;
  });
}

export async function listRiderPendingOffers(
  riderId: string,
  targetPool: Pool = defaultPool,
): Promise<RiderOfferSummary[]> {
  const res = await targetPool.query<RiderOfferSummary>(
    `SELECT id AS offer_id, order_id
     FROM offers
     WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > clock_timestamp()
     ORDER BY created_at ASC`,
    [riderId],
  );
  return res.rows;
}

export interface AcceptOfferResult {
  order: OrderDto;
  version: number;
  alreadyAccepted: boolean;
}

export async function acceptOfferTx(
  riderId: string,
  offerId: string,
  targetPool: Pool = defaultPool,
): Promise<AcceptOfferResult> {
  return runInTransaction(targetPool, async (client) => {
    const initialOfferRes = await client.query<{
      id: string;
      order_id: string;
      rider_id: string;
    }>('SELECT id, order_id, rider_id FROM offers WHERE id = $1', [offerId]);
    const initialOffer = initialOfferRes.rows[0];
    if (!initialOffer || initialOffer.rider_id !== riderId) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Offer not found');
    }

    // Lock order row first, then re-read offer and lock rider row.
    const orderRes = await client.query<OrderRow>(
      'SELECT * FROM orders WHERE id = $1 FOR UPDATE',
      [initialOffer.order_id],
    );
    const order = orderRes.rows[0];
    if (!order) {
      throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Order not found');
    }

    const offerRes = await client.query<{ status: string }>(
      'SELECT status FROM offers WHERE id = $1',
      [offerId],
    );
    const offerStatus = offerRes.rows[0]?.status;
    if (offerStatus === 'ACCEPTED' && order.rider_id === riderId) {
      return {
        order: mapOrderRow(order),
        version: order.version,
        alreadyAccepted: true,
      };
    }

    if (order.status !== 'READY' || order.rider_id !== null) {
      throw new AppError(
        409,
        ERROR_CODES.ORDER_UNAVAILABLE,
        'Order is no longer available',
      );
    }

    const updateOfferRes = await client.query(
      `UPDATE offers SET status = 'ACCEPTED'
       WHERE id = $1 AND rider_id = $2
         AND status = 'PENDING' AND expires_at > clock_timestamp()`,
      [offerId, riderId],
    );
    if (updateOfferRes.rowCount === 0) {
      throw new AppError(
        409,
        ERROR_CODES.OFFER_EXPIRED,
        'Offer has expired or is no longer pending',
      );
    }

    await client.query(
      'SELECT user_id FROM riders WHERE user_id = $1 FOR UPDATE',
      [riderId],
    );
    const updateRiderRes = await client.query(
      `UPDATE riders SET active_load = active_load + 1
       WHERE user_id = $1 AND active_load < capacity`,
      [riderId],
    );
    if (updateRiderRes.rowCount === 0) {
      throw new AppError(
        409,
        ERROR_CODES.CAPACITY_FULL,
        'Rider capacity is full',
      );
    }

    const updateOrderRes = await client.query<OrderRow>(
      `UPDATE orders
       SET rider_id = $2, assigned_at = now(), version = version + 1
       WHERE id = $1 AND status = 'READY' AND rider_id IS NULL
       RETURNING *`,
      [order.id, riderId],
    );
    const updatedOrder = updateOrderRes.rows[0];
    if (!updatedOrder) {
      throw new AppError(
        409,
        ERROR_CODES.ORDER_UNAVAILABLE,
        'Order is no longer available',
      );
    }

    return {
      order: mapOrderRow(updatedOrder),
      version: updatedOrder.version,
      alreadyAccepted: false,
    };
  });
}

export async function expireOfferTx(
  offerId: string,
  targetPool: Pool = defaultPool,
): Promise<string | null> {
  return runInTransaction(targetPool, async (client) => {
    const offerRes = await client.query<{ order_id: string }>(
      'SELECT order_id FROM offers WHERE id = $1',
      [offerId],
    );
    const offer = offerRes.rows[0];
    if (!offer) {
      return null;
    }

    await client.query('SELECT id FROM orders WHERE id = $1 FOR UPDATE', [
      offer.order_id,
    ]);

    const expireRes = await client.query<{ order_id: string }>(
      `UPDATE offers SET status = 'EXPIRED'
       WHERE id = $1 AND status = 'PENDING' AND expires_at <= clock_timestamp()
       RETURNING order_id`,
      [offerId],
    );
    return expireRes.rows[0]?.order_id ?? null;
  });
}

export async function findOverduePendingOffers(
  limit: number = 100,
  targetPool: Pool = defaultPool,
): Promise<string[]> {
  const res = await targetPool.query<{ id: string }>(
    `SELECT id FROM offers
     WHERE status = 'PENDING' AND expires_at <= clock_timestamp()
     ORDER BY expires_at ASC
     LIMIT $1`,
    [limit],
  );
  return res.rows.map((r) => r.id);
}

export interface StuckOrderCursor {
  createdAtText: string;
  id: string;
}

export interface StuckReadyOrdersResult {
  orderIds: string[];
  nextCursor: StuckOrderCursor | null;
}

export async function findStuckReadyOrders(
  limit: number = 100,
  cursor: StuckOrderCursor | null = null,
  targetPool: Pool = defaultPool,
): Promise<StuckReadyOrdersResult> {
  const res = await targetPool.query<{ id: string; created_at_text: string }>(
    `SELECT o.id, o.created_at::text AS created_at_text
     FROM orders o
     WHERE o.status = 'READY'
       AND o.rider_id IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM offers f
         WHERE f.order_id = o.id AND f.status = 'PENDING'
       )
       AND (
         $2::text IS NULL
         OR (o.created_at, o.id) > ($2::timestamptz, $3::uuid)
       )
     ORDER BY o.created_at ASC, o.id ASC
     LIMIT $1`,
    [limit, cursor?.createdAtText ?? null, cursor?.id ?? null],
  );

  const last = res.rows.at(-1);
  const nextCursor: StuckOrderCursor | null =
    res.rows.length === limit && last
      ? { createdAtText: last.created_at_text, id: last.id }
      : null;

  return {
    orderIds: res.rows.map((r) => r.id),
    nextCursor,
  };
}

export async function findReadyOrdersWithoutRiderOver2m(
  targetPool: Pool = defaultPool,
): Promise<Array<{ id: string; age_seconds: number }>> {
  const res = await targetPool.query<{ id: string; age_seconds: number }>(
    `SELECT id, EXTRACT(EPOCH FROM (clock_timestamp() - ready_at))::int AS age_seconds
     FROM orders
     WHERE status = 'READY'
       AND rider_id IS NULL
       AND ready_at IS NOT NULL
       AND ready_at < clock_timestamp() - interval '2 minutes'
     ORDER BY ready_at ASC
     LIMIT 200`,
  );
  return res.rows;
}
