import { existsSync } from 'node:fs';
import http from 'node:http';
import { createApp } from './app.js';

// Load local .env when present without failing in hosted environments that inject env vars directly.
if (existsSync('.env')) {
  process.loadEnvFile('.env');
}

const port = Number(process.env.PORT ?? '3000');
const server = http.createServer(createApp());

server.listen(port, () => {
  const address = server.address();
  const listeningPort =
    address !== null && typeof address === 'object' ? address.port : port;
  console.log(`Tomato Live listening on port ${listeningPort}`);
});
