import http from 'node:http';
import { getEnv } from './config/env.js';
import { closePg } from './db/pg.js';
import { closeRedis } from './db/redis.js';
import { startDispatchSystem } from './modules/dispatch/dispatch.queue.js';
import { startOfflineCleanupTimer } from './modules/riders/riders.service.js';
import { publishOrderStatus } from './modules/tracking/tracking.pubsub.js';
import { getSharedTrackingPubSub } from './modules/tracking/tracking.service.js';
import { createApp } from './app.js';

const env = getEnv();
const dispatchSystem = await startDispatchSystem();
const trackingPubSub = getSharedTrackingPubSub();

const app = createApp({
  orders: {
    onOrderStatusChanged: async ({ order, version }) => {
      await publishOrderStatus(order, version);
      if (order.status === 'READY') {
        await dispatchSystem.enqueueDispatch(order.id);
      }
    },
  },
  tracking: {
    pubsub: trackingPubSub,
  },
});

const server = http.createServer(app);
const stopOfflineCleanup = startOfflineCleanupTimer();

server.listen(env.PORT, () => {
  const address = server.address();
  const listeningPort =
    address !== null && typeof address === 'object' ? address.port : env.PORT;
  console.log(`Tomato Live listening on port ${listeningPort}`);
});

let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  console.log(`Received ${signal}, shutting down...`);
  stopOfflineCleanup();
  // End open SSE streams first so server.close() does not hang.
  trackingPubSub.closeAllStreams();

  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });

  await Promise.allSettled([
    dispatchSystem.close(),
    trackingPubSub.close(),
    closePg(),
    closeRedis(),
  ]);
  process.exit(0);
}

process.on('SIGINT', () => {
  void shutdown('SIGINT');
});

process.on('SIGTERM', () => {
  void shutdown('SIGTERM');
});
