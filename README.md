# Tomato Live

[#tomato-live](#tomato-live)

**Food is ready. The nearest free rider gets it. The customer watches it arrive.** A backend that takes orders, dispatches them to riders through a queue with no double assignment, tracks riders live over SSE with an ETA, verifies payment webhooks, and answers support questions from real order data.

![Node](https://img.shields.io/badge/node-22%2B-3c873a?logo=nodedotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/typescript-strict-3178c6?logo=typescript&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/postgresql-16-336791?logo=postgresql&logoColor=white)
![Redis](https://img.shields.io/badge/redis-7-dc382d?logo=redis&logoColor=white)
![Status](https://img.shields.io/badge/status-in%20progress-orange)

Built for the Software Engineer (Backend) build round: order dispatch and live tracking for a city doing 50,000 orders a day.

- Live API: https://tomato-live-m2ap.onrender.com
- API docs: https://tomato-live-m2ap.onrender.com/docs
- Repo: https://github.com/Harshit-Awasthi-05/Tomato-Live

```mermaid
flowchart LR
  Client[Customer / Restaurant / Rider / Admin] --> API
  Pay[Mock payment provider] --> API
  subgraph App[One Node.js service]
    API[HTTP API]
    W[Dispatch worker]
    SSE[SSE gateway]
    AI[Support module]
  end
  API --> PG[(PostgreSQL)]
  API -->|locations, jobs, events| R[(Redis)]
  R -->|jobs| W
  W --> PG
  W --> R
  R -->|pub/sub| SSE
  SSE --> Client
  API --> AI
  AI --> PG
  AI --> LLM[LLM API]
```

PostgreSQL is the source of truth for orders, rider load and offers. Redis holds rider positions, the BullMQ queue and pub/sub for live events. Queue jobs and events are only triggers: every decision is re-checked in PostgreSQL.

## Feature status

[#feature-status](#feature-status)

| Item | What | Status |
|---|---|---|
| Setup | TypeScript strict, lint, Vitest, env validation, Docker Compose, `pg` and Redis clients | Done |
| Migrations | `users`, `customers`, `restaurants`, `riders` with a checksummed, re-runnable runner | Done |
| M1 | Auth and roles (JWT), validation, one error format | Done |
| M2 | Order state machine, idempotent order creation | Done |
| M3 | Rider locations in Redis GEO, 60 s offline detection | Done |
| M4 | Dispatch: offers, 30 s accept window, no double assignment | Done |
| M5 | Live tracking over SSE with ETA | Done |
| M6 | Payment webhook, signature check, idempotent | Done |
| M7 | AI support with tool calls, delay classification for ops | Done |
| G1 | Integration tests for dispatch races | Done |
| G2 | Simulator: 200 orders, 100 moving riders | Done |
| Bonus | Rate limiting (`POST /api/auth/login`: 10 failed attempts per IP+email and 30 per IP per 15 min; `POST /api/support/ask`: 20 requests per customer per 15 min; reproduce `429 RATE_LIMITED` with 11 wrong-password `POST /api/auth/login` calls for one email); batching & surge-aware assignment | Rate limiting: Done. Batching & surge: Not built |

This table is updated after every task.

## How an order flows

[#how-an-order-flows](#how-an-order-flows)

```mermaid
flowchart LR
  placed["PLACED<br/>customer, Idempotency-Key"] --> paid["Payment webhook<br/>signed, once per event"]
  paid --> accepted["ACCEPTED<br/>restaurant"]
  accepted --> ready["READY<br/>restaurant"]
  ready --> offer["Offer to nearest free rider<br/>30 s to accept"]
  offer --> picked["PICKED_UP<br/>rider"]
  picked --> delivered["DELIVERED<br/>rider, capacity released"]
```

1. **Place.** A customer posts an order with an `Idempotency-Key`. The same key and body return the same order. The same key with a different body returns 409.
2. **Pay.** A mock provider sends a signed webhook. The signature is checked on the raw body, each event id is processed once, and a wrong amount is rejected. Payment does not accept the order. It lets the restaurant accept it.
3. **Accept and ready.** The owning restaurant moves the order forward. Every change locks the order row first, so two requests cannot both win. Any illegal move returns 409.
4. **Dispatch.** When the order is READY, a queue job (never the HTTP request) finds riders near the restaurant, nearest first, drops riders silent for 60 s, and creates one offer that expires in 30 s.
5. **Accept the offer.** In one transaction the order is locked, then the rider. The offer, the rider's load and the order are each updated with a condition, and any miss rolls everything back with a 409.
6. **Track.** The customer opens an SSE stream and gets a snapshot, then status, location and ETA events.
7. **Deliver.** DELIVERED or CANCELLED releases the rider's capacity in the same transaction as the status change.

## Architecture

[#architecture](#architecture)

- One Node.js + TypeScript service runs the API, the dispatch worker and the SSE gateway.
- Routes handle HTTP and validation. Services hold business rules. Repos hold SQL. Routes never query the database.
- Plain parameterised SQL with `pg`, so locking stays visible and easy to explain.
- Every job is safe to run twice. A 3 s sweeper expires overdue offers and re-queues READY orders with no rider, which covers lost jobs and restarts.

### Why there is no double assignment

- Accept and timeout lock the same order row, so they run one after the other.
- Their time conditions are opposites, so an offer cannot be both accepted and expired. `clock_timestamp()` is used because `now()` would return the transaction start time.
- A late accept gets 409 `OFFER_EXPIRED`, even if the timeout job has not run yet.
- Unique indexes (one pending offer and one accepted offer per order) and a `CHECK (active_load BETWEEN 0 AND capacity)` are a second line of defence.
- Lock order is always order, then rider, so deadlocks cannot form. No Redis or network call happens while a row lock is held.

### Data model

| Table | Holds |
|---|---|
| `users` | id, role (customer, restaurant, rider, admin), name, email, password hash |
| `customers`, `restaurants` | user id, lat, lng |
| `riders` | user id, `capacity`, `active_load` |
| `orders` | status, payment status, total, items, drop point, idempotency key, version, timestamps |
| `offers` | order, rider, status (PENDING, ACCEPTED, EXPIRED, CANCELLED), `expires_at` |
| `webhook_events` | processed event ids |

All tables above exist. Migrations 001 to 003 create them.

### Trade-offs

| Chosen | Rejected | Why |
|---|---|---|
| One service | Microservices | Faster to build and deploy |
| PostgreSQL row locks | Redis distributed locks | The lock and the data stay in one transaction |
| Redis GEO | PostGIS writes per ping | Cheap, frequent updates |
| One offer at a time | Broadcast to many riders | Simple and fair, but slower when riders ignore offers |
| 3 s sweeper | Outbox table | Less code, a few seconds of delay after a crash |
| SSE | WebSocket | Tracking only flows one way |
| Plain SQL | ORM | Locking is easy to read and explain |
| Rules for delay reasons | Model classification | Repeatable and testable |

## Required API contract

[#required-api-contract](#required-api-contract)

| Endpoint | Who | Notes |
|---|---|---|
| `POST /api/auth/register` | public, not admin | Returns 201 `{user, token}` |
| `POST /api/auth/login` | public | Returns 200 `{token}`, rate limited |
| `POST /api/orders` | customer | `Idempotency-Key` header required |
| `GET /api/orders/:id` | owner, assigned rider, admin | Includes `id`, `status`, `total` |
| `POST /api/orders/:id/status` | by transition | Body `{status}` |
| `GET /api/orders/:id/track` | owning customer, admin | SSE stream (`snapshot`, `status`, `location`, `eta`, 15s `: heartbeat`); test with `curl -N -H "Authorization: Bearer <token>" <url>/api/orders/<id>/track` |
| `POST /api/riders/:id/location` | that rider | Body `{lat, lng}`, returns 204 |
| `GET /api/riders/:id/offers` | that rider | `{"offers": [{"offer_id", "order_id"}]}` |
| `POST /api/riders/:id/offers/:offerId/accept` | that rider | 409 on expired, full or taken |
| `POST /api/payments/webhook` | signature only | `X-Signature: t=<unix>,v1=<hex HMAC-SHA256>` |
| `POST /api/support/ask` | customer | Answers from tool results only (`{question, order_id?}` -> `{answer, order_id, status, delay_reason}`) |
| `GET /api/admin/delays` | admin | Lists unfinished delayed orders newest-first (up to 500 checked) with `delay_reason`, `facts`, and `truncated` |
| `POST /api/eval/actors` | public, only when `EVAL_HOOKS_ENABLED=true` | Test hook, exact shape from the brief; eval users have no email or password |
| `GET /health`, `GET /docs` | public | `/health` checks PG and Redis (200/503); `/docs` serves OpenAPI |

Every API error uses one shape (except `GET /health`, which returns HTTP `503` with `{status, checks}` on dependency failure):

```json
{"error": {"code": "ILLEGAL_TRANSITION", "message": "...", "details": {}}}
```

## Run it locally

[#run-it-locally](#run-it-locally)

Tools: Node 22 or later, Docker, git.

```bash
cp .env.example .env          # PowerShell: Copy-Item .env.example .env
docker compose up -d          # PostgreSQL 16 and Redis 7 (noeviction)
npm install
npm run migrate
npm run dev
```

Checks:

```bash
npm run typecheck
npm run lint
npm test                      # integration tests need the Docker database running
npm run build
npm run check:integrity       # read-only DB invariant check (capacity, active_load, accepted offers)
```

Back up the `public` schema outside the repository (`pg_dump` version must match or exceed the server version) and test restoring into a separate database:

```bash
pg_dump "$DATABASE_URL" --schema=public -Fc -f ../tomato_live_backup.dump
pg_restore -d "$RESTORE_TEST_DATABASE_URL" --clean --if-exists --no-owner --no-privileges ../tomato_live_backup.dump
```

If Redis restarts and loses data, the BullMQ sweeper automatically re-registers on startup and re-queues stuck `READY` orders; riders reconnect on their next location ping.

Check free-tier usage in Render Dashboard (Web Service hours & Key Value memory/connections/`noeviction`), Supabase Dashboard (database size & active connections), and Google AI Studio (`aistudio.google.com/rate-limit`).

Integration tests use a separate `tomato_live_test` database and refuse to run against any other name.

For a production-style run: `npm run build`, `npm run migrate:prod`, then `npm start`.

Run the local load simulator (with `EVAL_HOOKS_ENABLED=true` on the target server):

```bash
npm run simulate -- --target local
npm run simulate:stress -- --target local   # 300 orders in 2 minutes
```

Or run with Docker against the Compose services (override `localhost` in `.env` with the Compose service names on the Compose network):

```bash
docker build -t tomato-live .
docker run --rm --network tomatolive_default --env-file .env \
  -e DATABASE_URL=postgres://postgres:postgres@postgres:5432/tomato_live \
  -e REDIS_URL=redis://redis:6379 \
  -p 3000:3000 tomato-live
```

## Configuration

[#configuration](#configuration)

All variables are validated with Zod at startup. The server will not start with a missing or invalid value. Never commit `.env`.

| Variable | Purpose |
|---|---|
| `PORT` | HTTP port, `0` picks a free one and the real port is logged |
| `DATABASE_URL` | PostgreSQL connection string |
| `REDIS_URL` | Redis connection string |
| `JWT_SECRET` | Token signing, at least 32 characters. Replace the placeholder in `.env.example` |
| `EVAL_HOOKS_ENABLED` | `true` exposes `POST /api/eval/actors` |
| `TRUST_PROXY` | Set to `true` behind a reverse proxy (e.g. Render); defaults to `false` |
| `PAYMENT_WEBHOOK_SECRET` | HMAC secret for `POST /api/payments/webhook` (public test value: `whsec_aiopen_r2_test`) |
| `ADMIN_EMAIL` | Admin email used only by `npm run seed:admin` |
| `ADMIN_PASSWORD` | Admin password used only by `npm run seed:admin` |
| `LLM_API_KEY` | Optional Gemini API key (`x-goog-api-key` header); if missing or rate-limited, support falls back to template answers |
| `LLM_MODEL` | Optional Gemini model name; defaults to `gemini-3.5-flash-lite` |

## Test logins

[#test-logins](#test-logins)

- Customer (demo): `demo-customer@tomatolive.example` / `DemoCust#2026!tl`
- Restaurant (demo): `demo-restaurant@tomatolive.example` / `DemoRest#2026!tl`
- Rider (demo): `demo-rider@tomatolive.example` / `DemoRider#2026!tl`
- Admin (demo-only): `demo-admin@tomatolive.example` / `DemoAdmin#2026!tl`

## Assumptions

[#assumptions](#assumptions)

The brief does not define these, so they are project decisions:

- Order body `{restaurant_id, items:[{name,qty,price}], drop?:{lat,lng}}`, status body `{status}`, location body `{lat, lng}`.
- `items` allows 1–50 items with positive integer `qty` (max 100,000) and `price`; `total` is capped at 2,147,483,647, and `Idempotency-Key` must be 1–255 non-whitespace characters.
- `total` is calculated on the server from the items, as an integer.
- Cancellation: a customer only while PLACED, a restaurant while PLACED or ACCEPTED, an admin in any state except DELIVERED and CANCELLED. A paid order that is cancelled becomes `REFUND_REQUIRED`.
- Dispatch radius is 5 km. A rider not seen for 60 s is offline.
- Location pings accept Redis GEO latitude in `[-85.05112878, 85.05112878]` and longitude in `[-180, 180]`. Eval riders start offline until their first ping.
- A repeated webhook returns 200 and changes nothing. A replayed order request returns the original order with 201.
- Webhook timestamps (`t` in `X-Signature`) are accepted within ±300 seconds of server time.
- ETA is straight-line distance × 1.3 at 20 km/h, with 15 minutes of preparation time.
- AI support tool names are `get_order_status`, `get_rider_location` and `get_delay_reason`.
- Auth request fields: register `{name,email,password,role,lat,lng}`, login `{email,password}`. Public registration cannot create an admin.
- Passwords must be 8 characters to 72 bytes (`bcrypt` limit). For `rider` registration, `lat` and `lng` are optional and ignored (`riders` stores capacity/load only).
- `POST /api/eval/actors` caps each call at 1,000 riders, 100 restaurants, 1,000 customers (`rider_capacity` 1–20, default 2), and 200,000 total eval users; restaurants/customers are placed radially within 1 km of `near`, and eval users have no email or password.
- `TRUST_PROXY` defaults to `false` for direct connections and should be set to `true` behind a reverse proxy (such as Render) so `trust proxy = 1` is enabled; login rate limiting caps failures at 10 per IP+email (hashed in Redis) and 30 per IP per 15 minutes.
- `GET /api/orders/:id/track` subscribes to Redis Pub/Sub and buffers events while loading the DB snapshot, replays only newer-version `status` events, re-checks DB status/version and rider staleness on each 15s heartbeat, and closes when `DELIVERED` or `CANCELLED`.
- `POST /api/support/ask` caps `question` at 500 chars and rate-limits customers at 20 requests per 15 minutes; Gemini calls use `x-goog-api-key` with an 8s per-call timeout (1 retry on transient error, no retry on `429`), a 15s overall deadline, and at most 3 tool rounds, falling back to a deterministic template if the key is missing, a tool was skipped, or another status is named.
- `GET /api/admin/delays` fetches up to 501 unfinished orders newest-first (`created_at DESC, id DESC`), checks only the first 500, sets `truncated: true` if more exist, and reads rider `lastseen` scores in one Redis `ZMSCORE` call; delay thresholds (first match wins) are `PAYMENT_PENDING` (>2m from `created_at`), `RESTAURANT_NOT_ACCEPTED` (>5m from `paid_at`), `FOOD_PREPARING` (>15m from `accepted_at`), `NO_RIDER_AVAILABLE` (>2m from `ready_at`), `RIDER_OFFLINE` (>60s silent), `PICKUP_DELAYED` (>10m from `assigned_at`), `DELIVERY_DELAYED` (>30m from `picked_up_at`).
- Live deployment (`https://tomato-live-m2ap.onrender.com`) passed the earlier end-to-end smoke test (`/health`, `/docs/`, `POST /api/eval/actors`, location pings, `POST /api/orders`, signed/replayed/forged webhooks, `ACCEPTED` → `READY` → offer/accept → `PICKED_UP` → `DELIVERED`, SSE `/api/orders/:id/track` with `snapshot`/`status`/`eta`/`location`, `POST /api/support/ask` answered by Gemini in `1717 ms`, and order persistence across redeploy) as well as `simulate:stress --target live` (`seed=1798042564441`, `300/300` delivered, `0` 5xx/failures, `p50=1508ms`, `p95=3791ms`) and Supabase integrity check (`check:integrity` `ok: true`); Render Key Value Maxmemory Policy is confirmed as `noeviction`, while live Render Redis memory and connection limits remain **not verified** until confirmed in the Render Dashboard.

## Limitations

[#limitations](#limitations)

- With two orders on one rider, the ETA ignores the other drop.
- One offer at a time means an ignored offer costs up to 30 s.
- Straight-line ETA does not follow roads.
- Free-tier hosting can sleep or pause, so the live link is monitored.

## Repo layout

[#repo-layout](#repo-layout)

| Folder | Holds |
|---|---|
| `src/config/` | Environment validation |
| `src/db/` | `pg` pool, transaction helper, Redis client, migration runner |
| `src/common/` | Shared errors, auth, validation |
| `src/modules/` | Feature modules, each with routes, service and repo |
| `migrations/` | Forward-only SQL, tracked with checksums |
| `tests/unit/`, `tests/integration/` | Unit tests and tests against real PostgreSQL and Redis |
| `docs/openapi.yaml` | API docs served at `/docs` |

## AI usage log

[#ai-usage-log](#ai-usage-log)

AI tools were used for scaffolding, code and review. Every entry records what was generated and what was checked or changed by hand.

| Date | Tool | Task | Generated | Checked or changed by hand |
|---|---|---|---|---|
| 2026-12-21 | Antigravity | Task 1 / Step 1: Project scaffold | `package.json`, `tsconfig.json`, `eslint.config.mjs`, `vitest.config.ts`, `.gitignore`, `.env.example`, `README.md`, `src/app.ts`, `src/server.ts`, `tests/unit/smoke.test.ts`, and initial folder structure | Verified `typecheck`, `lint`, `test`, `build`, and `start` pass against strict TypeScript and `AGENTS.md` rules. |
| 2026-12-21 | Antigravity | Task 1 / Step 2: Env, Docker Compose, PG & Redis | `docker-compose.yml`, `src/config/env.ts`, `src/db/pg.ts`, `src/db/redis.ts`, `src/server.ts`, `tests/unit/env.test.ts`, `README.md` | Added 32-char `JWT_SECRET` minimum, PG pool `max: 10` & error handler, Redis fail-fast timeouts & error handler, graceful shutdown, and `PORT=0`/`PORT=abc` env tests. |
| 2026-12-21 | Antigravity | Task 1 / Step 3: Schema migration & runner | `migrations/001_users_and_actors.sql`, `src/db/migrate.ts`, `src/db/migrate-cli.ts`, `package.json`, `tests/unit/migrate.test.ts`, `tests/integration/migrate.test.ts`, `README.md` | Added `pg_advisory_xact_lock`, SHA-256 checksum immutability check, `DEFAULT gen_random_uuid()` on `users.id`, and real-Postgres integration tests on `tomato_live_test`. |
| 2026-12-21 | Antigravity | Task 1 / Step 4: Shared error format | `src/common/errors.ts`, `src/app.ts`, `tests/unit/errors.test.ts`, `package.json`, `README.md` | Added Express 5 app, 100kb JSON limit, 404/400/413/500 error envelope without stack traces or echoed values, x-powered-by disabled, and unit tests. |
| 2026-12-21 | Antigravity | Fix README layout and remove internal doc references | `README.md` | Removed references to internal spec/planning docs; added Configuration, Assumptions, and Required API contract sections to match the fixed layout. |
| 2026-12-21 | Antigravity | Task 1 / Step 5: Auth, JWT, roles, and admin seed | `src/common/auth.ts`, `src/common/rate-limit.ts`, `src/modules/auth/*`, `src/db/seed-admin.ts`, `src/app.ts`, `vitest.config.ts`, `tests/unit/auth.test.ts`, `tests/integration/auth.test.ts`, `.env.example`, `package.json`, `README.md` | Added HS256-only JWT verification with Zod payload checks, Redis login failure rate limit, dummy bcrypt timing check, 72-byte password cap, case-insensitive email normalization, sequential integration tests, and env-only admin seed script. |
| 2026-12-21 | Antigravity | Task 1 / Step 6: Eval actors hook | `src/modules/eval/*`, `src/app.ts`, `tests/integration/eval.test.ts`, `README.md` | Added `POST /api/eval/actors` gated by `EVAL_HOOKS_ENABLED`, radial 1 km jitter, `rider_capacity` 1–20, 20,000 total eval user cap, batch `unnest` transaction, and integration tests. |
| 2026-12-21 | Antigravity | Task 1 / Step 7: Health and OpenAPI docs | `docs/openapi.yaml`, `src/common/health.ts`, `src/common/openapi.ts`, `src/app.ts`, `tests/unit/health-docs.test.ts`, `tests/integration/health.test.ts`, `package.json`, `README.md` | Removed `GET /` placeholder, added 2s-timeout parallel PG/Redis `/health` endpoint, OpenAPI 3.0.3 spec at `/docs` via `swagger-ui-express` + `yaml`, `$ref` & `swagger-parser` validation, and unit/integration tests. |
| 2026-12-21 | Antigravity | Health check resilience fixes | `src/db/pg.ts`, `src/common/health.ts`, `tests/unit/health-docs.test.ts`, `README.md` | Added `keepAlive: true` and per-query 2s deadline + temporary client error listener in `checkPgHealth`, shared in-flight `/health` probe coalescing, and unit tests. |
| 2026-12-21 | Antigravity | Task 1 / Step 8: Dockerfile, proxy, rate limit, eval cap | `Dockerfile`, `.dockerignore`, `src/app.ts`, `src/common/rate-limit.ts`, `src/modules/eval/eval.repo.ts`, `docs/openapi.yaml`, `tests/integration/auth.test.ts`, `README.md` | Added multi-stage non-root Node 22 Alpine Dockerfile (`exec node dist/server.js` after migrations), `trust proxy`, per-IP + hashed-email login rate limits, 200,000 eval cap, and local Docker verification. |
| 2026-12-21 | Antigravity | Task 1 / Step 8 review fixes (`TRUST_PROXY`, atomic rate limit, Docker docs) | `src/config/env.ts`, `src/app.ts`, `src/common/rate-limit.ts`, `.env.example`, `tests/unit/env.test.ts`, `tests/unit/auth.test.ts`, `tests/integration/auth.test.ts`, `README.md` | Gated `trust proxy` behind `TRUST_PROXY` (default `false`), replaced `incr`+`expire` with atomic Lua fixed-window TTL, updated `docker run` Compose network example, and added `X-Forwarded-For` / TTL tests. |
| 2026-12-21 | Antigravity | First deploy documentation | `README.md` | Added live Render URL, `/docs` link, and demo admin test login. |
| 2026-12-22 | Antigravity | Task 2: Orders, idempotency, and state machine | `migrations/002_orders_and_offers.sql`, `src/modules/orders/*`, `src/app.ts`, `docs/openapi.yaml`, `tests/unit/orders-state-machine.test.ts`, `tests/integration/orders.test.ts`, `tests/integration/migrate.test.ts`, `README.md` | Added `orders`/`offers` migration, canonical `request_hash` idempotency, locked state-machine transitions with capacity release and after-commit hook, OpenAPI docs, and 20-iteration race tests against real PostgreSQL. |
| 2026-12-22 | Antigravity | Task 3: Payment webhook | `migrations/003_webhook_events.sql`, `src/config/env.ts`, `.env.example`, `src/app.ts`, `src/modules/payments/*`, `docs/openapi.yaml`, `tests/unit/payments.test.ts`, `tests/integration/payments.test.ts`, `tests/unit/env.test.ts`, `tests/integration/migrate.test.ts`, `README.md` | Added `webhook_events` migration, `PAYMENT_WEBHOOK_SECRET` env check, raw-body `POST /api/payments/webhook` before `express.json()`, strict `X-Signature` & ±300s timestamp verification, transactional idempotency (`422` rollback on wrong amount), and 20-iteration parallel event tests. |
| 2026-12-22 | Antigravity | Task 4: Rider locations & offline detection | `src/modules/riders/*`, `src/app.ts`, `src/server.ts`, `docs/openapi.yaml`, `tests/integration/riders-location.test.ts`, `README.md` | Added `POST /api/riders/:id/location` Redis pipeline (`GEOADD`/`ZADD`/`PUBLISH`), atomic Lua 60s offline cleanup every 10s (`unref` + shutdown stop), `GEOSEARCH` + `ZMSCORE` nearest-online query, last-position helper, and controllable-clock Redis integration tests. |
| 2026-12-22 | Antigravity | Fix stale README notes | `README.md` | Updated Data model and Configuration notes to reflect migrations 001–003 and `PAYMENT_WEBHOOK_SECRET`. |
| 2026-12-22 | Antigravity | Error handler redaction & logging | `src/common/errors.ts`, `tests/unit/errors.test.ts`, `README.md` | Logged `name`, 200-char `message`, `stack`, `request_id`, `route`, and `status` with `postgres://`/`redis://` redaction; verified logs do not leak secrets. |
| 2026-12-22 | Antigravity | Task 5: Dispatch queue, offers, and races | `package.json`, `package-lock.json`, `src/modules/dispatch/*`, `src/app.ts`, `src/server.ts`, `docs/openapi.yaml`, `tests/integration/dispatch.test.ts`, `README.md` | Added BullMQ queue/worker (concurrency 10), 3s sweeper with Redis restart recovery, transactions A/B/C, `GET /api/riders/:id/offers` & `POST .../accept`, and 20x race tests with SQL invariant checks. |
| 2026-12-22 | Antigravity | Task 6: Race tests, sweeper cursor, and simulator | `src/modules/dispatch/*`, `tests/integration/dispatch-races.test.ts`, `scripts/simulate.ts`, `tsconfig.scripts.json`, `package.json`, `README.md` | Added microsecond keyset cursor to `findStuckReadyOrders`, 5 missing 20x race tests + starvation test, and `scripts/simulate.ts` (verified 200-order normal and 300-order stress presets locally with 0 failures). |
| 2026-12-22 | Antigravity | Task 7: Live tracking SSE and ETA | `src/modules/tracking/*`, `src/modules/orders/orders.service.ts`, `src/modules/dispatch/dispatch.service.ts`, `src/app.ts`, `src/server.ts`, `tests/unit/eta.test.ts`, `tests/integration/tracking.test.ts`, `docs/openapi.yaml`, `README.md` | Added pure ETA calculation, shared Redis Pub/Sub with refcounted channels, `GET /api/orders/:id/track` SSE with snapshot-load buffering, 15s heartbeat DB recovery, shutdown stream cleanup, OpenAPI docs, and unit/integration tests. |
| 2026-12-22 | Antigravity | Task 8: AI support & admin delays | `src/config/env.ts`, `.env.example`, `src/common/rate-limit.ts`, `src/modules/support/*`, `src/app.ts`, `tests/unit/env.test.ts`, `tests/unit/support-delay.test.ts`, `tests/integration/support.test.ts`, `docs/openapi.yaml`, `README.md` | Added optional `LLM_API_KEY`/`LLM_MODEL` (`gemini-3.5-flash-lite` default), Gemini REST tool-calling loop with `thoughtSignature` & `id` preservation, `x-goog-api-key` header, 8s/15s timeouts, template fallback, delay classifier, `/api/support/ask`, `/api/admin/delays`, unit/integration tests, and live Gemini tool-call check. |
| 2026-12-22 | Antigravity | Order `/api/admin/delays` newest-first with `truncated` | `src/modules/support/support.repo.ts`, `src/modules/support/support.service.ts`, `tests/integration/support.test.ts`, `docs/openapi.yaml`, `README.md` | Changed `findUnfinishedOrdersForDelays` to `ORDER BY created_at DESC, id DESC LIMIT limit+1`, returned `truncated`, added injectable `adminDelaysLimit` and integration test, and updated OpenAPI/README. |
| 2026-12-22 | Antigravity | Log Gemini call durations, tool rounds, and fallback reasons | `src/modules/support/support.llm.ts`, `src/modules/support/support.service.ts`, `tests/integration/support.test.ts`, `README.md` | Added single-line `support_ask` log (`call_durations_ms`, `tool_rounds`, `used_template`, `fallback_reason`, `http_status`/`error_type` without secrets/text) and updated `SYSTEM_PROMPT` to batch tool calls in one turn. |
| 2026-12-22 | Antigravity | Live deployment verification | `README.md` | Verified `https://tomato-live-m2ap.onrender.com` end-to-end (`/health`, `/docs/`, `/api/eval/actors`, location pings, order, signed/replayed/forged webhooks, SSE stream, dispatch offer/accept, `DELIVERED`, `/api/support/ask`) and removed untracked `test-support.ps1`. |
| 2026-12-22 | Antigravity | Live 5-ping SSE tracking & persistence check | `README.md` | Verified 6 `location` events and 10 `eta` events (decreasing `1038s` → `315s`) on `https://tomato-live-m2ap.onrender.com` and created order `d814a730-c1fb-49fc-b052-8f2d4f335ba0` for post-redeploy persistence verification. |
| 2026-12-22 | Antigravity | Monitoring, integrity check, and recovery docs | `src/common/request-logger.ts`, `src/app.ts`, `src/modules/dispatch/*`, `scripts/check-integrity.ts`, `package.json`, `tests/unit/request-logger.test.ts`, `tests/integration/monitoring.test.ts`, `README.md` | Added structured request logger (`res.on('close')`, route templates, noisy 2xx suppression), dispatch lifecycle & once-per-order 2m `READY` warning logs, read-only `check:integrity` script, local `pg_dump`/`pg_restore` test, and usage/recovery docs. |
| 2026-12-22 | Antigravity | SonarCloud security & reliability fixes | `src/modules/auth/auth.service.ts`, `src/modules/eval/eval.service.ts`, `src/modules/orders/orders.state-machine.ts`, `scripts/simulate.ts`, `Dockerfile`, `tests/integration/auth.test.ts`, `tests/unit/orders-state-machine.test.ts`, `README.md` | Generated `DUMMY_BCRYPT_HASH` at startup, switched eval jitter to `randomBytes`, added code-unit comparator to `sortKeysRecursively`, switched `mulberry32` to `>>> 0`, added `--ignore-scripts` in `Dockerfile`, and verified `typecheck`, `lint`, `build`, `npm test`, Docker `register`/`login`, and `mulberry32` sequence equivalence. |
| 2026-12-23 | Antigravity | Fixed simulator target allowlist | `scripts/simulate.ts`, `README.md` | Replaced `--url` and `SIM_BASE_URL` with `--target local|live` (default `local`) mapped to fixed URLs and rejected other values. |
| 2026-12-23 | Antigravity | Final code review (`TASK_REVIEW.md`) | `src/common/request-logger.ts`, `tests/unit/request-logger.test.ts`, `README.md` | Preserved mounted router prefixes on 400/403/409/500 error logs without logging IDs or query strings; verified `npm test` (23/23, 122/122), 20x `dispatch-races.test.ts`, local `simulate` (200/200) & `simulate:stress` (300/300), and `check:integrity` (`ok: true`). |
| 2026-12-23 | Antigravity | Documentation & clean-clone check | `README.md`, `ARCHITECTURE.md` | Verified `docs/openapi.yaml`, clean-clone setup against `tomato_live_clean` (`npm ci`, `migrate`, `typecheck`, `lint`, `build`, `test:unit`), live Gemini support answer, and logged live deploy smoke test results (marking Render Redis settings as not verified). |
| 2026-12-23 | Antigravity | Encode simulator path IDs (`S7044`) | `scripts/simulate.ts`, `README.md` | Wrapped API response IDs in `encodeURIComponent()` in `scripts/simulate.ts` request paths and verified `typecheck`, `lint`, and local `simulate` (`200/200` delivered, `0` failures). |
| 2026-12-23 | Antigravity | Add live demo test logins | `README.md` | Registered and verified `POST /api/auth/login` (`200`) for demo `customer`, `restaurant`, and `rider` accounts on `https://tomato-live-m2ap.onrender.com` and added them to `Test logins`. |
| 2026-12-23 | Antigravity | Verify and document demo admin login | `README.md` | Verified `POST /api/auth/login` (`200`) and `GET /api/admin/delays` (`200`) for `demo-admin@tomatolive.example` on `https://tomato-live-m2ap.onrender.com` and updated `Test logins`. |
| 2026-12-23 | Antigravity | Live stress & final check | `README.md` | Ran `simulate:stress --target live` (`seed=1798042564441`, `300/300` delivered, `0` 5xx/failures, `p50=1508ms`, `p95=3791ms`), verified live `/health`, demo-customer order + signed/replayed webhook + Gemini support answer, noted user-confirmed Render `noeviction` and Supabase `check:integrity`, and kept Render memory/connection limits marked not verified. |
| 2026-12-24 | Antigravity | Deduplicate transaction & test setup | `src/db/pg.ts`, `src/modules/*/*.repo.ts`, `tests/integration/dispatch-test-helper.ts`, `tests/integration/dispatch*.test.ts`, `README.md` | Moved identical `runInTransaction` to `src/db/pg.ts` and shared `dispatch` test setup to `tests/integration/dispatch-test-helper.ts`; verified `typecheck`, `lint`, `build`, `npm test` (23/23, 122/122), 20x `dispatch-races.test.ts`, and local `simulate:stress` (`300/300`). |
| 2026-12-24 | Antigravity | Verify live rate limit & update README | `README.md` | Verified `429 RATE_LIMITED` on the 11th wrong-password `POST /api/auth/login` on live (`1`–`10` returned `401`) and documented rate-limiting endpoints, limits, and reproduction in `Feature status`. |