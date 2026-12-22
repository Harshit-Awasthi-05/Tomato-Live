import { describe, expect, it } from 'vitest';
import {
  answerMentionsWrongStatus,
  buildTemplateAnswer,
  classifyDelayReason,
  type DelayOrderInput,
} from '../../src/modules/support/support.delay.js';

const NOW = 1_700_000_000_000;
const secAgo = (s: number) => new Date(NOW - s * 1000);

function baseOrder(overrides: Partial<DelayOrderInput> = {}): DelayOrderInput {
  return {
    status: 'PLACED',
    payment_status: 'PAID',
    rider_id: null,
    created_at: secAgo(30),
    paid_at: secAgo(20),
    accepted_at: null,
    ready_at: null,
    assigned_at: null,
    picked_up_at: null,
    ...overrides,
  };
}

describe('classifyDelayReason', () => {
  it('returns NOT_DELAYED for DELIVERED or CANCELLED orders', () => {
    expect(
      classifyDelayReason(
        baseOrder({ status: 'DELIVERED', created_at: secAgo(7200) }),
        null,
        NOW,
      ).delay_reason,
    ).toBe('NOT_DELAYED');

    expect(
      classifyDelayReason(
        baseOrder({ status: 'CANCELLED', payment_status: 'PENDING', created_at: secAgo(7200) }),
        null,
        NOW,
      ).delay_reason,
    ).toBe('NOT_DELAYED');
  });

  it('classifies PAYMENT_PENDING from created_at > 2 min', () => {
    expect(
      classifyDelayReason(
        baseOrder({ payment_status: 'PENDING', created_at: secAgo(120) }),
        null,
        NOW,
      ).delay_reason,
    ).toBe('NOT_DELAYED');

    expect(
      classifyDelayReason(
        baseOrder({ payment_status: 'PENDING', created_at: secAgo(121) }),
        null,
        NOW,
      ).delay_reason,
    ).toBe('PAYMENT_PENDING');
  });

  it('classifies RESTAURANT_NOT_ACCEPTED from paid_at > 5 min', () => {
    expect(
      classifyDelayReason(
        baseOrder({ status: 'PLACED', payment_status: 'PAID', paid_at: secAgo(300) }),
        null,
        NOW,
      ).delay_reason,
    ).toBe('NOT_DELAYED');

    expect(
      classifyDelayReason(
        baseOrder({ status: 'PLACED', payment_status: 'PAID', paid_at: secAgo(301) }),
        null,
        NOW,
      ).delay_reason,
    ).toBe('RESTAURANT_NOT_ACCEPTED');
  });

  it('classifies FOOD_PREPARING from accepted_at > 15 min', () => {
    expect(
      classifyDelayReason(
        baseOrder({ status: 'ACCEPTED', accepted_at: secAgo(900) }),
        null,
        NOW,
      ).delay_reason,
    ).toBe('NOT_DELAYED');

    expect(
      classifyDelayReason(
        baseOrder({ status: 'ACCEPTED', accepted_at: secAgo(901) }),
        null,
        NOW,
      ).delay_reason,
    ).toBe('FOOD_PREPARING');
  });

  it('classifies NO_RIDER_AVAILABLE from ready_at > 2 min', () => {
    expect(
      classifyDelayReason(
        baseOrder({ status: 'READY', rider_id: null, ready_at: secAgo(120) }),
        null,
        NOW,
      ).delay_reason,
    ).toBe('NOT_DELAYED');

    expect(
      classifyDelayReason(
        baseOrder({ status: 'READY', rider_id: null, ready_at: secAgo(121) }),
        null,
        NOW,
      ).delay_reason,
    ).toBe('NO_RIDER_AVAILABLE');
  });

  it('classifies RIDER_OFFLINE when assigned rider silent > 60s before PICKUP_DELAYED', () => {
    expect(
      classifyDelayReason(
        baseOrder({
          status: 'READY',
          rider_id: 'r1',
          ready_at: secAgo(900),
          assigned_at: secAgo(700),
        }),
        NOW - 61_000,
        NOW,
      ).delay_reason,
    ).toBe('RIDER_OFFLINE');

    expect(
      classifyDelayReason(
        baseOrder({
          status: 'READY',
          rider_id: 'r1',
          ready_at: secAgo(900),
          assigned_at: secAgo(700),
        }),
        null,
        NOW,
      ).delay_reason,
    ).toBe('RIDER_OFFLINE');
  });

  it('classifies PICKUP_DELAYED when assigned > 10 min and rider online', () => {
    expect(
      classifyDelayReason(
        baseOrder({
          status: 'READY',
          rider_id: 'r1',
          ready_at: secAgo(900),
          assigned_at: secAgo(601),
        }),
        NOW - 10_000,
        NOW,
      ).delay_reason,
    ).toBe('PICKUP_DELAYED');
  });

  it('classifies DELIVERY_DELAYED when picked_up > 30 min and rider online', () => {
    expect(
      classifyDelayReason(
        baseOrder({
          status: 'PICKED_UP',
          rider_id: 'r1',
          picked_up_at: secAgo(1800),
        }),
        NOW - 10_000,
        NOW,
      ).delay_reason,
    ).toBe('NOT_DELAYED');

    expect(
      classifyDelayReason(
        baseOrder({
          status: 'PICKED_UP',
          rider_id: 'r1',
          picked_up_at: secAgo(1801),
        }),
        NOW - 10_000,
        NOW,
      ).delay_reason,
    ).toBe('DELIVERY_DELAYED');
  });
});

describe('grounding helpers', () => {
  it('detects when model answer mentions a different status', () => {
    expect(answerMentionsWrongStatus('Your order is DELIVERED.', 'READY')).toBe(true);
    expect(answerMentionsWrongStatus('Your order was picked up.', 'ACCEPTED')).toBe(true);
    expect(answerMentionsWrongStatus('Your order is READY and on schedule.', 'READY')).toBe(false);
  });

  it('builds deterministic template answers without wrong statuses', () => {
    const answer = buildTemplateAnswer({
      status: 'ACCEPTED',
      payment_status: 'PAID',
      delay_reason: 'FOOD_PREPARING',
      eta_seconds: 900,
      has_rider: false,
    });
    expect(answer).toContain('ACCEPTED');
    expect(answerMentionsWrongStatus(answer, 'ACCEPTED')).toBe(false);
  });
});
