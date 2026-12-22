import http from 'node:http';
import { getEnv } from './config/env.js';
import { closePg } from './db/pg.js';
import { closeRedis } from './db/redis.js';
import { startDispatchSystem } from './modules/dispatch/dispatch.queue.js';
import { startOfflineCleanupTimer } from './modules/riders/riders.service.js';
import { createApp } from './app.js';

const env = getEnv();
const dispatchSystem = await startDispatchSystem();

const app = createApp({
  orders: {
    onOrderStatusChanged: async ({ order }) => {
      if (order.status === 'READY') {
        await dispatchSystem.enqueueDispatch(order.id);
      }
    },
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

  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });

  await Promise.allSettled([
    dispatchSystem.close(),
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
