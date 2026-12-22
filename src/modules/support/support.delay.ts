import type { OrderStatus, PaymentStatus } from '../orders/orders.state-machine.js';

export type DelayReason =
  | 'NOT_DELAYED'
  | 'PAYMENT_PENDING'
  | 'RESTAURANT_NOT_ACCEPTED'
  | 'FOOD_PREPARING'
  | 'NO_RIDER_AVAILABLE'
  | 'RIDER_OFFLINE'
  | 'PICKUP_DELAYED'
  | 'DELIVERY_DELAYED';

export interface DelayOrderInput {
  status: OrderStatus;
  payment_status: PaymentStatus;
  rider_id: string | null;
  created_at: Date;
  paid_at: Date | null;
  accepted_at: Date | null;
  ready_at: Date | null;
  assigned_at: Date | null;
  picked_up_at: Date | null;
}

export interface DelayClassification {
  delay_reason: DelayReason;
  facts: {
    elapsed_seconds: number | null;
    threshold_seconds: number | null;
    rider_last_seen_age_seconds: number | null;
  };
}

const MINUTE_MS = 60_000;
const PAYMENT_PENDING_THRESHOLD_MS = 2 * MINUTE_MS;
const RESTAURANT_NOT_ACCEPTED_THRESHOLD_MS = 5 * MINUTE_MS;
const FOOD_PREPARING_THRESHOLD_MS = 15 * MINUTE_MS;
const NO_RIDER_AVAILABLE_THRESHOLD_MS = 2 * MINUTE_MS;
const RIDER_OFFLINE_THRESHOLD_MS = 60_000;
const PICKUP_DELAYED_THRESHOLD_MS = 10 * MINUTE_MS;
const DELIVERY_DELAYED_THRESHOLD_MS = 30 * MINUTE_MS;

function toElapsedSeconds(since: Date | null, nowMs: number): number | null {
  if (!since) return null;
  return Math.max(0, Math.floor((nowMs - since.getTime()) / 1000));
}

export function classifyDelayReason(
  order: DelayOrderInput,
  riderLastSeenMs: number | null,
  nowMs: number = Date.now(),
): DelayClassification {
  const riderAgeMs =
    order.rider_id !== null && riderLastSeenMs !== null
      ? Math.max(0, nowMs - riderLastSeenMs)
      : null;
  const riderAgeSeconds =
    riderAgeMs !== null ? Math.floor(riderAgeMs / 1000) : null;

  if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
    return {
      delay_reason: 'NOT_DELAYED',
      facts: {
        elapsed_seconds: null,
        threshold_seconds: null,
        rider_last_seen_age_seconds: riderAgeSeconds,
      },
    };
  }

  if (order.payment_status === 'PENDING') {
    const ageMs = nowMs - order.created_at.getTime();
    if (ageMs > PAYMENT_PENDING_THRESHOLD_MS) {
      return {
        delay_reason: 'PAYMENT_PENDING',
        facts: {
          elapsed_seconds: toElapsedSeconds(order.created_at, nowMs),
          threshold_seconds: PAYMENT_PENDING_THRESHOLD_MS / 1000,
          rider_last_seen_age_seconds: riderAgeSeconds,
        },
      };
    }
  }

  if (order.status === 'PLACED' && order.payment_status === 'PAID' && order.paid_at) {
    const ageMs = nowMs - order.paid_at.getTime();
    if (ageMs > RESTAURANT_NOT_ACCEPTED_THRESHOLD_MS) {
      return {
        delay_reason: 'RESTAURANT_NOT_ACCEPTED',
        facts: {
          elapsed_seconds: toElapsedSeconds(order.paid_at, nowMs),
          threshold_seconds: RESTAURANT_NOT_ACCEPTED_THRESHOLD_MS / 1000,
          rider_last_seen_age_seconds: riderAgeSeconds,
        },
      };
    }
  }

  if (order.status === 'ACCEPTED' && order.accepted_at) {
    const ageMs = nowMs - order.accepted_at.getTime();
    if (ageMs > FOOD_PREPARING_THRESHOLD_MS) {
      return {
        delay_reason: 'FOOD_PREPARING',
        facts: {
          elapsed_seconds: toElapsedSeconds(order.accepted_at, nowMs),
          threshold_seconds: FOOD_PREPARING_THRESHOLD_MS / 1000,
          rider_last_seen_age_seconds: riderAgeSeconds,
        },
      };
    }
  }

  if (order.status === 'READY' && order.rider_id === null && order.ready_at) {
    const ageMs = nowMs - order.ready_at.getTime();
    if (ageMs > NO_RIDER_AVAILABLE_THRESHOLD_MS) {
      return {
        delay_reason: 'NO_RIDER_AVAILABLE',
        facts: {
          elapsed_seconds: toElapsedSeconds(order.ready_at, nowMs),
          threshold_seconds: NO_RIDER_AVAILABLE_THRESHOLD_MS / 1000,
          rider_last_seen_age_seconds: riderAgeSeconds,
        },
      };
    }
  }

  if (order.rider_id !== null) {
    if (riderLastSeenMs === null || (riderAgeMs !== null && riderAgeMs > RIDER_OFFLINE_THRESHOLD_MS)) {
      return {
        delay_reason: 'RIDER_OFFLINE',
        facts: {
          elapsed_seconds: riderAgeSeconds,
          threshold_seconds: RIDER_OFFLINE_THRESHOLD_MS / 1000,
          rider_last_seen_age_seconds: riderAgeSeconds,
        },
      };
    }
  }

  if (order.status === 'READY' && order.rider_id !== null && order.assigned_at) {
    const ageMs = nowMs - order.assigned_at.getTime();
    if (ageMs > PICKUP_DELAYED_THRESHOLD_MS) {
      return {
        delay_reason: 'PICKUP_DELAYED',
        facts: {
          elapsed_seconds: toElapsedSeconds(order.assigned_at, nowMs),
          threshold_seconds: PICKUP_DELAYED_THRESHOLD_MS / 1000,
          rider_last_seen_age_seconds: riderAgeSeconds,
        },
      };
    }
  }

  if (order.status === 'PICKED_UP' && order.picked_up_at) {
    const ageMs = nowMs - order.picked_up_at.getTime();
    if (ageMs > DELIVERY_DELAYED_THRESHOLD_MS) {
      return {
        delay_reason: 'DELIVERY_DELAYED',
        facts: {
          elapsed_seconds: toElapsedSeconds(order.picked_up_at, nowMs),
          threshold_seconds: DELIVERY_DELAYED_THRESHOLD_MS / 1000,
          rider_last_seen_age_seconds: riderAgeSeconds,
        },
      };
    }
  }

  return {
    delay_reason: 'NOT_DELAYED',
    facts: {
      elapsed_seconds: null,
      threshold_seconds: null,
      rider_last_seen_age_seconds: riderAgeSeconds,
    },
  };
}

export function buildTemplateAnswer(params: {
  status: OrderStatus;
  payment_status: PaymentStatus;
  delay_reason: DelayReason;
  eta_seconds: number | null;
  has_rider: boolean;
}): string {
  const { status, payment_status, delay_reason, eta_seconds, has_rider } = params;

  const etaText =
    eta_seconds !== null
      ? ` Estimated arrival is about ${Math.max(1, Math.ceil(eta_seconds / 60))} minute(s).`
      : '';

  const delayMessages: Record<DelayReason, string> = {
    NOT_DELAYED: 'The order is currently on schedule.',
    PAYMENT_PENDING: 'Payment is still pending confirmation.',
    RESTAURANT_NOT_ACCEPTED: 'The restaurant has not confirmed the order yet.',
    FOOD_PREPARING: 'The kitchen is still preparing your food.',
    NO_RIDER_AVAILABLE: 'We are still finding an available nearby rider.',
    RIDER_OFFLINE: 'The assigned rider has not sent a recent location update.',
    PICKUP_DELAYED: 'The assigned rider has not picked up the order yet.',
    DELIVERY_DELAYED: 'The delivery is taking longer than expected in transit.',
  };

  const baseStatus = `Your order is currently ${status} (payment: ${payment_status}${
    has_rider ? ', rider assigned' : ', no rider assigned yet'
  }).`;

  return `${baseStatus} ${delayMessages[delay_reason]}${etaText}`;
}

const STATUS_PATTERNS: Array<{ status: OrderStatus; regex: RegExp }> = [
  { status: 'PLACED', regex: /\bplaced\b/i },
  { status: 'ACCEPTED', regex: /\baccepted\b/i },
  { status: 'READY', regex: /\bready\b/i },
  { status: 'PICKED_UP', regex: /\bpicked[_\s-]?up\b/i },
  { status: 'DELIVERED', regex: /\bdelivered\b/i },
  { status: 'CANCELLED', regex: /\bcancell?ed\b/i },
];

export function answerMentionsWrongStatus(
  answer: string,
  actualStatus: OrderStatus,
): boolean {
  for (const { status, regex } of STATUS_PATTERNS) {
    if (status !== actualStatus && regex.test(answer)) {
      return true;
    }
  }
  return false;
}
