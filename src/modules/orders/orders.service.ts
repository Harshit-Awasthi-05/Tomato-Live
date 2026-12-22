import type { Pool } from 'pg';
import type { AuthUser } from '../../common/auth.js';
import { AppError, ERROR_CODES } from '../../common/errors.js';
import { pool as defaultPool } from '../../db/pg.js';
import {
  createOrderIdempotent,
  findOrderById,
  mapOrderRow,
  transitionOrderStatus,
  type OrderDto,
  type OrderItem,
} from './orders.repo.js';
import {
  canActorAccessOrder,
  computeRequestHash,
  type OrderStatus,
} from './orders.state-machine.js';

export type OrderStatusChangedHook = (event: {
  order: OrderDto;
  previousStatus: OrderStatus;
  version: number;
}) => Promise<void> | void;

export const noopStatusChangedHook: OrderStatusChangedHook = () => {};

export interface CreateOrderInput {
  restaurant_id: string;
  items: OrderItem[];
  drop?: { lat: number; lng: number } | undefined;
}

export async function createOrder(
  customerId: string,
  idempotencyKey: string,
  input: CreateOrderInput,
  total: number,
  targetPool: Pool = defaultPool,
): Promise<OrderDto> {
  // Hash validated body before filling in default drop.
  const hashPayload: CreateOrderInput =
    input.drop !== undefined
      ? { restaurant_id: input.restaurant_id, items: input.items, drop: input.drop }
      : { restaurant_id: input.restaurant_id, items: input.items };

  const requestHash = computeRequestHash(hashPayload);
  const row = await createOrderIdempotent(
    {
      customerId,
      restaurantId: input.restaurant_id,
      items: input.items,
      total,
      drop: input.drop,
      idempotencyKey,
      requestHash,
    },
    targetPool,
  );
  return mapOrderRow(row);
}

export async function getOrder(
  orderId: string,
  actor: AuthUser,
  targetPool: Pool = defaultPool,
): Promise<OrderDto> {
  const row = await findOrderById(orderId, targetPool);
  if (!row) {
    throw new AppError(404, ERROR_CODES.NOT_FOUND, 'Order not found');
  }
  if (!canActorAccessOrder(actor, row)) {
    throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Access denied');
  }
  return mapOrderRow(row);
}

export async function changeOrderStatus(
  orderId: string,
  actor: AuthUser,
  targetStatus: OrderStatus,
  targetPool: Pool = defaultPool,
  onStatusChanged: OrderStatusChangedHook = noopStatusChangedHook,
): Promise<OrderDto> {
  const result = await transitionOrderStatus(
    orderId,
    actor,
    targetStatus,
    targetPool,
  );
  const dto = mapOrderRow(result.order);

  // Run after-commit hook outside the transaction; failures must not fail the HTTP request.
  try {
    await onStatusChanged({
      order: dto,
      previousStatus: result.previousStatus,
      version: result.order.version,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Unknown error';
    console.error(`After-commit hook failed for order ${dto.id}:`, message);
  }

  return dto;
}
