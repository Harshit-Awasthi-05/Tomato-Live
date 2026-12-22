import type { Pool } from 'pg';
import { pool as defaultPool } from '../../db/pg.js';
import type { OrderStatus } from '../orders/orders.state-machine.js';

export interface OrderTrackingSnapshot {
  id: string;
  customer_id: string;
  rider_id: string | null;
  status: OrderStatus;
  version: number;
  accepted_at: Date | null;
  drop_lat: number;
  drop_lng: number;
  restaurant_lat: number;
  restaurant_lng: number;
}

export async function findOrderTrackingSnapshot(
  orderId: string,
  targetPool: Pool = defaultPool,
): Promise<OrderTrackingSnapshot | null> {
  const res = await targetPool.query<OrderTrackingSnapshot>(
    `SELECT o.id, o.customer_id, o.rider_id, o.status, o.version,
            o.accepted_at, o.drop_lat, o.drop_lng,
            r.lat AS restaurant_lat, r.lng AS restaurant_lng
     FROM orders o
     JOIN restaurants r ON r.user_id = o.restaurant_id
     WHERE o.id = $1`,
    [orderId],
  );
  return res.rows[0] ?? null;
}
