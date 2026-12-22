import { describe, expect, it } from 'vitest';
import {
  calculateEtaSeconds,
  haversineKm,
  travelSeconds,
} from '../../src/modules/tracking/eta.js';

const REST = { lat: 12.9716, lng: 77.5946 };
const DROP = { lat: 12.9816, lng: 77.6046 };
const RIDER_NEAR = { lat: 12.972, lng: 77.595, stale: false };
const RIDER_FAR = { lat: 13.02, lng: 77.65, stale: false };

describe('ETA calculation (unit)', () => {
  it('returns null when no rider, stale rider, DELIVERED, or CANCELLED', () => {
    expect(
      calculateEtaSeconds({
        status: 'READY',
        acceptedAt: null,
        restaurant: REST,
        drop: DROP,
        riderPosition: null,
      }),
    ).toBeNull();

    expect(
      calculateEtaSeconds({
        status: 'PICKED_UP',
        acceptedAt: null,
        restaurant: REST,
        drop: DROP,
        riderPosition: { ...RIDER_NEAR, stale: true },
      }),
    ).toBeNull();

    expect(
      calculateEtaSeconds({
        status: 'DELIVERED',
        acceptedAt: null,
        restaurant: REST,
        drop: DROP,
        riderPosition: RIDER_NEAR,
      }),
    ).toBeNull();

    expect(
      calculateEtaSeconds({
        status: 'CANCELLED',
        acceptedAt: null,
        restaurant: REST,
        drop: DROP,
        riderPosition: RIDER_NEAR,
      }),
    ).toBeNull();
  });

  it('uses 15 min prep before accepted_at and remaining prep after accepted_at', () => {
    const restToDrop = travelSeconds(haversineKm(REST, DROP));
    const etaPlaced = calculateEtaSeconds({
      status: 'PLACED',
      acceptedAt: null,
      restaurant: REST,
      drop: DROP,
      riderPosition: RIDER_NEAR,
      nowMs: 1_700_000_000_000,
    });
    expect(etaPlaced).toBe(900 + restToDrop);

    const acceptedAt = new Date(1_700_000_000_000);
    const etaAcceptedAfter5Min = calculateEtaSeconds({
      status: 'ACCEPTED',
      acceptedAt,
      restaurant: REST,
      drop: DROP,
      riderPosition: RIDER_NEAR,
      nowMs: 1_700_000_000_000 + 5 * 60_000,
    });
    expect(etaAcceptedAfter5Min).toBe(600 + restToDrop);
  });

  it('uses max(riderToRest, 0) + restToDrop when READY, and riderToDrop when PICKED_UP', () => {
    const riderToRest = travelSeconds(haversineKm(RIDER_FAR, REST));
    const restToDrop = travelSeconds(haversineKm(REST, DROP));
    expect(
      calculateEtaSeconds({
        status: 'READY',
        acceptedAt: new Date(1_700_000_000_000),
        restaurant: REST,
        drop: DROP,
        riderPosition: RIDER_FAR,
      }),
    ).toBe(riderToRest + restToDrop);

    expect(
      calculateEtaSeconds({
        status: 'PICKED_UP',
        acceptedAt: new Date(1_700_000_000_000),
        restaurant: REST,
        drop: DROP,
        riderPosition: RIDER_NEAR,
      }),
    ).toBe(travelSeconds(haversineKm(RIDER_NEAR, DROP)));
  });
});
