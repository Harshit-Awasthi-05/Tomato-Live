import { createHash } from 'node:crypto';
import type { AuthUser, UserRole } from '../../common/auth.js';
import { AppError, ERROR_CODES } from '../../common/errors.js';

export const ORDER_STATUSES = [
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
] as const;

export type OrderStatus = (typeof ORDER_STATUSES)[number];

export const PAYMENT_STATUSES = ['PENDING', 'PAID', 'REFUND_REQUIRED'] as const;
export type PaymentStatus = (typeof PAYMENT_STATUSES)[number];

export type StatusTimestampColumn =
  | 'accepted_at'
  | 'ready_at'
  | 'picked_up_at'
  | 'delivered_at'
  | 'cancelled_at';

export interface TransitionRule {
  allowedRoles: readonly UserRole[];
  requiresPaid?: boolean;
  timestampColumn: StatusTimestampColumn;
  releasesRiderCapacity?: boolean;
}

export const ORDER_TRANSITIONS: Partial<
  Record<OrderStatus, Partial<Record<OrderStatus, TransitionRule>>>
> = {
  PLACED: {
    ACCEPTED: {
      allowedRoles: ['restaurant'],
      requiresPaid: true,
      timestampColumn: 'accepted_at',
    },
    CANCELLED: {
      allowedRoles: ['customer', 'restaurant', 'admin'],
      timestampColumn: 'cancelled_at',
      releasesRiderCapacity: true,
    },
  },
  ACCEPTED: {
    READY: {
      allowedRoles: ['restaurant'],
      timestampColumn: 'ready_at',
    },
    CANCELLED: {
      allowedRoles: ['restaurant', 'admin'],
      timestampColumn: 'cancelled_at',
      releasesRiderCapacity: true,
    },
  },
  READY: {
    PICKED_UP: {
      allowedRoles: ['rider'],
      timestampColumn: 'picked_up_at',
    },
    CANCELLED: {
      allowedRoles: ['admin'],
      timestampColumn: 'cancelled_at',
      releasesRiderCapacity: true,
    },
  },
  PICKED_UP: {
    DELIVERED: {
      allowedRoles: ['rider'],
      timestampColumn: 'delivered_at',
      releasesRiderCapacity: true,
    },
    CANCELLED: {
      allowedRoles: ['admin'],
      timestampColumn: 'cancelled_at',
      releasesRiderCapacity: true,
    },
  },
};

export function canRoleEverSetStatus(
  role: UserRole,
  targetStatus: OrderStatus,
): boolean {
  for (const fromMap of Object.values(ORDER_TRANSITIONS)) {
    const rule = fromMap?.[targetStatus];
    if (rule && rule.allowedRoles.includes(role)) {
      return true;
    }
  }
  return false;
}

export function canActorAccessOrder(
  actor: AuthUser,
  order: { customer_id: string; restaurant_id: string; rider_id: string | null },
): boolean {
  if (actor.role === 'admin') {
    return true;
  }
  if (actor.role === 'customer') {
    return actor.id === order.customer_id;
  }
  if (actor.role === 'restaurant') {
    return actor.id === order.restaurant_id;
  }
  return order.rider_id !== null && actor.id === order.rider_id;
}

export function validateOrderTransition(
  actor: AuthUser,
  order: {
    status: OrderStatus;
    payment_status: PaymentStatus;
    customer_id: string;
    restaurant_id: string;
    rider_id: string | null;
  },
  targetStatus: OrderStatus,
): TransitionRule {
  // Check 3: role & ownership (403) before transition & payment rules (409).
  if (!canActorAccessOrder(actor, order)) {
    throw new AppError(403, ERROR_CODES.FORBIDDEN, 'Access denied');
  }

  // PLACED is never a valid target state for an existing order and always maps to 409 (Check 4).
  if (
    targetStatus !== 'PLACED' &&
    !canRoleEverSetStatus(actor.role, targetStatus)
  ) {
    throw new AppError(
      403,
      ERROR_CODES.FORBIDDEN,
      'Role cannot set this status',
    );
  }

  const rule = ORDER_TRANSITIONS[order.status]?.[targetStatus];
  if (rule !== undefined && !rule.allowedRoles.includes(actor.role)) {
    throw new AppError(
      403,
      ERROR_CODES.FORBIDDEN,
      'Role cannot perform this transition',
    );
  }

  // Check 4: transition & payment (409).
  if (rule === undefined) {
    throw new AppError(
      409,
      ERROR_CODES.ILLEGAL_TRANSITION,
      `Cannot transition from ${order.status} to ${targetStatus}`,
      { from: order.status, to: targetStatus },
    );
  }

  if (rule.requiresPaid && order.payment_status !== 'PAID') {
    throw new AppError(
      409,
      ERROR_CODES.ILLEGAL_TRANSITION,
      'Order must be paid before accepting',
      { from: order.status, to: targetStatus, payment_status: order.payment_status },
    );
  }

  return rule;
}

function sortKeysRecursively(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortKeysRecursively);
  }
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    )) {
      const prop = record[key];
      if (prop !== undefined) {
        sorted[key] = sortKeysRecursively(prop);
      }
    }
    return sorted;
  }
  return value;
}

export function computeRequestHash(validatedBody: unknown): string {
  const canonical = JSON.stringify(sortKeysRecursively(validatedBody));
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}
