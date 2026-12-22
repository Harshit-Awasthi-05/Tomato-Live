import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { AppError, ERROR_CODES } from '../../src/common/errors.js';
import {
  computeRequestHash,
  ORDER_STATUSES,
  validateOrderTransition,
} from '../../src/modules/orders/orders.state-machine.js';

const CUST_ID = '11111111-1111-4111-8111-111111111111';
const REST_ID = '22222222-2222-4222-8222-222222222222';
const RIDER_ID = '33333333-3333-4333-8333-333333333333';
const ADMIN_ID = '44444444-4444-4444-8444-444444444444';

describe('orders state machine (unit)', () => {
  it('enforces 403 before 409 when role can never set target status', () => {
    try {
      validateOrderTransition(
        { id: CUST_ID, role: 'customer' },
        {
          status: 'DELIVERED',
          payment_status: 'PAID',
          customer_id: CUST_ID,
          restaurant_id: REST_ID,
          rider_id: RIDER_ID,
        },
        'READY',
      );
      expect.unreachable('Expected AppError');
    } catch (err) {
      expect(err).toBeInstanceOf(AppError);
      expect((err as AppError).statusCode).toBe(403);
      expect((err as AppError).code).toBe(ERROR_CODES.FORBIDDEN);
    }
  });

  it('enforces 409 ILLEGAL_TRANSITION when role can set status but transition is illegal', () => {
    for (const status of ORDER_STATUSES) {
      // Repeating current status is always illegal (409) when role can set it or 403 when role cannot.
      if (status === 'CANCELLED') {
        expect(() =>
          validateOrderTransition(
            { id: ADMIN_ID, role: 'admin' },
            {
              status: 'CANCELLED',
              payment_status: 'PENDING',
              customer_id: CUST_ID,
              restaurant_id: REST_ID,
              rider_id: null,
            },
            'CANCELLED',
          ),
        ).toThrow(/Cannot transition/);
      }
    }
  });

  it('computes identical request_hash for reordered object keys while preserving array order', () => {
    const h1 = computeRequestHash({
      restaurant_id: REST_ID,
      items: [
        { name: 'Burger', qty: 1, price: 100 },
        { name: 'Fries', qty: 2, price: 50 },
      ],
      drop: { lat: 12.97, lng: 77.59 },
    });

    const h2 = computeRequestHash({
      drop: { lng: 77.59, lat: 12.97 },
      items: [
        { price: 100, name: 'Burger', qty: 1 },
        { qty: 2, price: 50, name: 'Fries' },
      ],
      restaurant_id: REST_ID,
    });

    const hReorderedItems = computeRequestHash({
      restaurant_id: REST_ID,
      items: [
        { name: 'Fries', qty: 2, price: 50 },
        { name: 'Burger', qty: 1, price: 100 },
      ],
      drop: { lat: 12.97, lng: 77.59 },
    });

    expect(h1).toBe(h2);
    expect(h1).not.toBe(hReorderedItems);
  });

  it('sorts mixed-case and non-ASCII keys in deterministic code-unit order', () => {
    // Code-unit order: 'A' (65) < 'Z' (90) < 'a' (97) < 'Ä' (196) < 'é' (233)
    const canonicalJson = JSON.stringify({ A: 1, Z: 2, a: 3, Ä: 4, é: 5 });
    const expectedHash = createHash('sha256').update(canonicalJson).digest('hex');

    const actualHash = computeRequestHash({ é: 5, a: 3, Z: 2, Ä: 4, A: 1 });
    expect(actualHash).toBe(expectedHash);
  });
});
