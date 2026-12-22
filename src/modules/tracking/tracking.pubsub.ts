import { Redis } from 'ioredis';
import { getEnv } from '../../config/env.js';
import { redis as defaultRedis } from '../../db/redis.js';
import type { OrderStatus } from '../orders/orders.state-machine.js';

export type ChannelListener = (message: string) => void;

export function orderChannel(orderId: string): string {
  return `channel:order:${orderId}`;
}

export async function publishOrderStatus(
  order: { id: string; status: OrderStatus; rider_id: string | null },
  version: number,
  redisClient: Redis = defaultRedis,
): Promise<void> {
  try {
    await redisClient.publish(
      orderChannel(order.id),
      JSON.stringify({
        status: order.status,
        rider_id: order.rider_id,
        version,
      }),
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'Unknown error';
    console.error(`Failed to publish status for order ${order.id}:`, msg);
  }
}

export class TrackingPubSub {
  private subscriber: Redis | null = null;
  private readonly redisUrl: string | undefined;
  private readonly listeners = new Map<string, Set<ChannelListener>>();
  private readonly pendingSubscribes = new Map<string, Promise<void>>();
  private readonly openStreams = new Set<() => void>();
  private closed = false;

  constructor(redisUrl?: string) {
    this.redisUrl = redisUrl;
  }

  private getSubscriber(): Redis {
    if (this.subscriber === null) {
      const url = this.redisUrl ?? getEnv().REDIS_URL;
      const sub = new Redis(url, {
        maxRetriesPerRequest: null,
        connectTimeout: 2000,
      });
      sub.on('error', (err) => {
        console.error('Tracking subscriber Redis error:', err.message);
      });
      sub.on('message', (channel, message) => {
        const set = this.listeners.get(channel);
        if (!set) return;
        for (const fn of [...set]) {
          fn(message);
        }
      });
      this.subscriber = sub;
    }
    return this.subscriber;
  }

  async subscribe(channel: string, listener: ChannelListener): Promise<void> {
    if (this.closed) {
      return;
    }
    let set = this.listeners.get(channel);
    const isFirst = set === undefined;
    if (!set) {
      set = new Set();
      this.listeners.set(channel, set);
    }
    set.add(listener);

    if (isFirst) {
      const sub = this.getSubscriber();
      const subPromise = sub.subscribe(channel).then(() => undefined);
      this.pendingSubscribes.set(channel, subPromise);
      try {
        await subPromise;
      } finally {
        if (this.pendingSubscribes.get(channel) === subPromise) {
          this.pendingSubscribes.delete(channel);
        }
      }
    } else {
      const inflight = this.pendingSubscribes.get(channel);
      if (inflight) {
        await inflight;
      }
    }
  }

  async unsubscribe(channel: string, listener: ChannelListener): Promise<void> {
    const set = this.listeners.get(channel);
    if (!set) return;
    set.delete(listener);
    if (set.size === 0) {
      this.listeners.delete(channel);
      if (this.subscriber && this.subscriber.status !== 'end') {
        try {
          await this.subscriber.unsubscribe(channel);
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Unknown error';
          console.error(`Failed to unsubscribe ${channel}:`, msg);
        }
      }
    }
  }

  registerStream(closeFn: () => void): () => void {
    this.openStreams.add(closeFn);
    return () => {
      this.openStreams.delete(closeFn);
    };
  }

  closeAllStreams(): void {
    for (const closeFn of [...this.openStreams]) {
      closeFn();
    }
    this.openStreams.clear();
  }

  listenerCount(channel: string): number {
    return this.listeners.get(channel)?.size ?? 0;
  }

  activeChannelCount(): number {
    return this.listeners.size;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.closeAllStreams();
    this.listeners.clear();
    if (this.subscriber && this.subscriber.status !== 'end') {
      await this.subscriber.quit();
    }
  }
}
