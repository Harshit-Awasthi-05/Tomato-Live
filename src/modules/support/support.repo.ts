import type { Pool } from 'pg';
import { pool as defaultPool } from '../../db/pg.js';
import type { OrderStatus, PaymentStatus } from '../orders/orders.state-machine.js';

export interface SupportOrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  status: OrderStatus;
  payment_status: PaymentStatus;
  drop_lat: number;
  drop_lng: number;
  restaurant_lat: number;
  restaurant_lng: number;
  created_at: Date;
  paid_at: Date | null;
  accepted_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
  delivered_at: Date | null;
  cancelled_at: Date | null;
}

const SUPPORT_ORDER_SELECT = `
  SELECT o.id, o.customer_id, o.restaurant_id, o.rider_id,
         o.status, o.payment_status,
         o.drop_lat, o.drop_lng,
         r.lat AS restaurant_lat, r.lng AS restaurant_lng,
         o.created_at, o.paid_at, o.accepted_at, o.ready_at,
         o.assigned_at, o.picked_up_at, o.delivered_at, o.cancelled_at
  FROM orders o
  JOIN restaurants r ON r.user_id = o.restaurant_id
`;

export async function findSupportOrderById(
  orderId: string,
  targetPool: Pool = defaultPool,
): Promise<SupportOrderRow | null> {
  const res = await targetPool.query<SupportOrderRow>(
    `${SUPPORT_ORDER_SELECT} WHERE o.id = $1`,
    [orderId],
  );
  return res.rows[0] ?? null;
}

export async function findLatestSupportOrderForCustomer(
  customerId: string,
  targetPool: Pool = defaultPool,
): Promise<SupportOrderRow | null> {
  const res = await targetPool.query<SupportOrderRow>(
    `${SUPPORT_ORDER_SELECT}
     WHERE o.customer_id = $1
     ORDER BY o.created_at DESC, o.id DESC
     LIMIT 1`,
    [customerId],
  );
  return res.rows[0] ?? null;
}

export async function findUnfinishedOrdersForDelays(
  limit: number = 500,
  targetPool: Pool = defaultPool,
): Promise<SupportOrderRow[]> {
  const res = await targetPool.query<SupportOrderRow>(
    `${SUPPORT_ORDER_SELECT}
     WHERE o.status NOT IN ('DELIVERED', 'CANCELLED')
     ORDER BY o.created_at DESC, o.id DESC
     LIMIT $1`,
    [limit + 1],
  );
  return res.rows;
}
