import type { Redis } from 'ioredis';
import type { Pool } from 'pg';
import { AppError } from '../../common/errors.js';
import { pool as defaultPool } from '../../db/pg.js';
import { redis as defaultRedis } from '../../db/redis.js';
import type { OrderDto } from '../orders/orders.repo.js';
import { findNearestOnlineRiders } from '../riders/riders.service.js';
import {
  acceptOfferTx,
  createOfferTx,
  expireOfferTx,
  findOverduePendingOffers,
  findReadyOrdersWithoutRiderOver2m,
  findStuckReadyOrders,
  getOrderRestaurantCoords,
  listRiderPendingOffers,
  type CreatedOffer,
  type RiderOfferSummary,
  type StuckOrderCursor,
} from './dispatch.repo.js';

export interface SweeperState {
  stuckCursor: StuckOrderCursor | null;
  warnedReadyOrderIds?: Set<string>;
}

export interface DispatchDeps {
  pool?: Pool;
  redis?: Redis;
  nowMs?: () => number;
  enqueueDispatch?: (orderId: string) => Promise<void>;
  enqueueExpire?: (offerId: string) => Promise<void>;
  sweeperState?: SweeperState;
}

export function orderChannel(orderId: string): string {
  return `channel:order:${orderId}`;
}

export async function dispatchOrder(
  orderId: string,
  deps: DispatchDeps = {},
): Promise<CreatedOffer | null> {
  const targetPool = deps.pool ?? defaultPool;
  const coords = await getOrderRestaurantCoords(orderId, targetPool);
  if (!coords) {
    return null;
  }

  const candidates = await findNearestOnlineRiders(
    { lat: coords.lat, lng: coords.lng, radiusKm: 5, limit: 200 },
    {
      redis: deps.redis ?? defaultRedis,
      ...(deps.nowMs ? { nowMs: deps.nowMs } : {}),
    },
  );
  if (candidates.length === 0) {
    return null;
  }

  const offer = await createOfferTx(
    orderId,
    candidates.map((c) => c.riderId),
    targetPool,
  );
  if (offer) {
    console.info(
      JSON.stringify({
        event: 'dispatch_offer_created',
        order_id: offer.order_id,
        rider_id: offer.rider_id,
        offer_id: offer.id,
      }),
    );
  }
  if (offer && deps.enqueueExpire) {
    try {
      await deps.enqueueExpire(offer.id);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      console.error(`Failed to enqueue expire for offer ${offer.id}:`, msg);
    }
  }
  return offer;
}

export async function getRiderOffers(
  riderId: string,
  deps: DispatchDeps = {},
): Promise<RiderOfferSummary[]> {
  return listRiderPendingOffers(riderId, deps.pool ?? defaultPool);
}

export async function acceptOffer(
  riderId: string,
  offerId: string,
  deps: DispatchDeps = {},
): Promise<OrderDto> {
  let result;
  try {
    result = await acceptOfferTx(riderId, offerId, deps.pool ?? defaultPool);
  } catch (err) {
    if (err instanceof AppError) {
      console.warn(
        JSON.stringify({
          event: 'dispatch_offer_rejected',
          offer_id: offerId,
          rider_id: riderId,
          code: err.code,
        }),
      );
    }
    throw err;
  }

  if (!result.alreadyAccepted) {
    console.info(
      JSON.stringify({
        event: 'dispatch_offer_accepted',
        order_id: result.order.id,
        rider_id: riderId,
        offer_id: offerId,
      }),
    );
    try {
      const redisClient = deps.redis ?? defaultRedis;
      await redisClient.publish(
        orderChannel(result.order.id),
        JSON.stringify({
          status: result.order.status,
          rider_id: riderId,
          version: result.version,
        }),
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      console.error(
        `Failed to publish assignment event for order ${result.order.id}:`,
        msg,
      );
    }
  }

  return result.order;
}

export async function expireOffer(
  offerId: string,
  deps: DispatchDeps = {},
): Promise<string | null> {
  const expiredOrderId = await expireOfferTx(
    offerId,
    deps.pool ?? defaultPool,
  );
  if (expiredOrderId !== null) {
    console.info(
      JSON.stringify({
        event: 'dispatch_offer_expired',
        offer_id: offerId,
        order_id: expiredOrderId,
      }),
    );
  }
  if (expiredOrderId !== null && deps.enqueueDispatch) {
    try {
      await deps.enqueueDispatch(expiredOrderId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      console.error(
        `Failed to enqueue re-dispatch for order ${expiredOrderId}:`,
        msg,
      );
    }
  }
  return expiredOrderId;
}

const defaultSweeperState: SweeperState = {
  stuckCursor: null,
  warnedReadyOrderIds: new Set<string>(),
};

export async function runSweeper(deps: DispatchDeps = {}): Promise<void> {
  const targetPool = deps.pool ?? defaultPool;
  const sweeperState = deps.sweeperState ?? defaultSweeperState;
  const warnedIds =
    sweeperState.warnedReadyOrderIds ??
    (sweeperState.warnedReadyOrderIds = new Set<string>());
  const overdueOffers = await findOverduePendingOffers(100, targetPool);
  for (const offerId of overdueOffers) {
    await expireOffer(offerId, deps);
  }

  const readyOver2m = await findReadyOrdersWithoutRiderOver2m(targetPool);
  const currentReadyOver2mIds = new Set(readyOver2m.map((r) => r.id));
  for (const id of warnedIds) {
    if (!currentReadyOver2mIds.has(id)) {
      warnedIds.delete(id);
    }
  }
  for (const row of readyOver2m) {
    if (!warnedIds.has(row.id)) {
      warnedIds.add(row.id);
      console.warn(
        JSON.stringify({
          event: 'dispatch_ready_unassigned_2m',
          order_id: row.id,
          age_seconds: row.age_seconds,
        }),
      );
    }
  }

  if (deps.enqueueDispatch) {
    const { orderIds, nextCursor } = await findStuckReadyOrders(
      100,
      sweeperState.stuckCursor,
      targetPool,
    );
    sweeperState.stuckCursor = nextCursor;
    for (const orderId of orderIds) {
      try {
        await deps.enqueueDispatch(orderId);
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Unknown error';
        console.error(`Sweeper failed to enqueue dispatch for ${orderId}:`, msg);
      }
    }
  }
}
