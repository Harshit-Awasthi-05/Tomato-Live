import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { AppError, ERROR_CODES, type ErrorCode } from '../../common/errors.js';
import { getEnv } from '../../config/env.js';
import { pool as defaultPool } from '../../db/pg.js';
import type { OrderDto } from '../orders/orders.repo.js';
import { processPaymentWebhookEvent } from './payments.repo.js';

const MAX_TIMESTAMP_DRIFT_SECONDS = 300;
const HEX_SHA256_REGEX = /^[0-9a-f]{64}$/i;
const DIGITS_REGEX = /^\d+$/;

const webhookPayloadSchema = z.object({
  id: z.string().min(1, 'Event id is required'),
  type: z.literal('payment.succeeded'),
  data: z.object({
    order_id: z.string().uuid('Invalid order_id'),
    amount: z.number().int().positive(),
  }),
});

export type PaymentUpdatedHook = (order: OrderDto) => Promise<void> | void;

export interface PaymentWebhookDeps {
  pool?: Pool;
  secret?: string;
  nowSeconds?: () => number;
  onOrderPaymentUpdated?: PaymentUpdatedHook;
}

function rejectWebhook(
  reason: string,
  code: ErrorCode = ERROR_CODES.VALIDATION_ERROR,
): never {
  // Log reason only; never log raw body, signature header, or secret.
  console.warn(`Webhook rejected: ${reason}`);
  throw new AppError(400, code, reason);
}

export function parseSignatureHeader(header: string | undefined): {
  timestamp: number;
  v1: string;
} {
  if (typeof header !== 'string' || header.length === 0) {
    rejectWebhook('Missing X-Signature header');
  }

  let tRaw: string | undefined;
  let v1Raw: string | undefined;

  for (const part of header.split(',')) {
    const trimmed = part.trim();
    if (trimmed.length === 0) {
      rejectWebhook('Malformed X-Signature header');
    }
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex <= 0) {
      rejectWebhook('Malformed X-Signature header');
    }
    const key = trimmed.slice(0, eqIndex);
    const val = trimmed.slice(eqIndex + 1);

    if (key === 't') {
      if (tRaw !== undefined) {
        rejectWebhook('Duplicate t in X-Signature header');
      }
      tRaw = val;
    } else if (key === 'v1') {
      if (v1Raw !== undefined) {
        rejectWebhook('Duplicate v1 in X-Signature header');
      }
      v1Raw = val;
    } else {
      rejectWebhook('Unexpected field in X-Signature header');
    }
  }

  if (tRaw === undefined || !DIGITS_REGEX.test(tRaw)) {
    rejectWebhook('Invalid timestamp in X-Signature header');
  }
  if (v1Raw === undefined || !HEX_SHA256_REGEX.test(v1Raw)) {
    rejectWebhook('Invalid v1 digest in X-Signature header');
  }

  const timestamp = Number(tRaw);
  if (!Number.isSafeInteger(timestamp)) {
    rejectWebhook('Invalid timestamp in X-Signature header');
  }

  return { timestamp, v1: v1Raw };
}

export function verifyWebhookSignature(
  header: string | undefined,
  rawBody: Buffer,
  secret: string,
  nowSeconds: number = Math.floor(Date.now() / 1000),
): number {
  const { timestamp, v1 } = parseSignatureHeader(header);

  if (Math.abs(nowSeconds - timestamp) > MAX_TIMESTAMP_DRIFT_SECONDS) {
    rejectWebhook('Webhook timestamp outside allowed window');
  }

  const signedPayload = Buffer.concat([
    Buffer.from(`${timestamp}.`, 'utf8'),
    rawBody,
  ]);
  const expected = createHmac('sha256', secret).update(signedPayload).digest();
  const provided = Buffer.from(v1, 'hex');

  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    rejectWebhook('Invalid webhook signature');
  }

  return timestamp;
}

export async function handlePaymentWebhook(
  signatureHeader: string | undefined,
  rawBody: Buffer,
  deps: PaymentWebhookDeps = {},
): Promise<{ received: true }> {
  const secret = deps.secret ?? getEnv().PAYMENT_WEBHOOK_SECRET;
  const now = deps.nowSeconds ? deps.nowSeconds() : Math.floor(Date.now() / 1000);

  verifyWebhookSignature(signatureHeader, rawBody, secret, now);

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody.toString('utf8'));
  } catch {
    rejectWebhook('Invalid JSON body', ERROR_CODES.INVALID_JSON);
  }

  const validated = webhookPayloadSchema.safeParse(parsedJson);
  if (!validated.success) {
    console.warn('Webhook rejected: Invalid webhook payload');
    throw validated.error;
  }

  const result = await processPaymentWebhookEvent(
    {
      eventId: validated.data.id,
      orderId: validated.data.data.order_id,
      amount: validated.data.data.amount,
    },
    deps.pool ?? defaultPool,
  );

  if (result.changed && result.order && deps.onOrderPaymentUpdated) {
    try {
      await deps.onOrderPaymentUpdated(result.order);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Unknown error';
      console.error(
        `Payment after-commit hook failed for order ${result.order.id}:`,
        message,
      );
    }
  }

  return { received: true };
}
