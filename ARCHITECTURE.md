# Tomato Live: Architecture

Source of truth: the official problem statement. Anything marked **(A)** is an assumption, not a requirement. See section 11 for open questions.

## 1. Overview

One Node.js + TypeScript service runs the API, the dispatch worker and the SSE gateway.

- **PostgreSQL** is the source of truth for orders, riders' load and offers.
- **Redis** holds rider positions, the BullMQ queue and pub/sub for live events.
- **Rule:** queue jobs and events are only triggers. Every decision is re-checked in PostgreSQL.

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

**Libraries (A):** Express, `pg` with plain SQL (transactions stay visible), Zod, `jsonwebtoken`, `bcrypt`, `ioredis`, BullMQ, Vitest, Swagger UI.

### Folder structure

```
src/
  server.ts  app.ts
  config/            env validation
  db/                pg pool, transaction helper, redis
  common/            auth, errors, health, openapi, request-logger, rate limit
  modules/
    auth/ orders/ riders/ dispatch/
    tracking/ payments/ support/ eval/
migrations/
tests/unit/  tests/integration/
  scripts/           simulate.ts, check-integrity.ts
docs/openapi.yaml
```

Each module has `routes`, `service` and `repo` files.

## 2. Data model

IDs are UUIDs. Times are `timestamptz`. Money is an integer **(A)**.

### Tables

**users**

| Column | Type | Constraints |
|---|---|---|
| id | uuid | PK |
| role | text | NOT NULL, CHECK in (customer, restaurant, rider, admin) |
| name | text | NOT NULL |
| email | text | UNIQUE, NULL for eval actors |
| password_hash | text | NULL for eval actors |
| created_at | timestamptz | NOT NULL default now() |

**customers** and **restaurants** (same shape)

| Column | Type | Constraints |
|---|---|---|
| user_id | uuid | PK, FK users |
| lat, lng | double precision | NOT NULL |

**riders**

| Column | Type | Constraints |
|---|---|---|
| user_id | uuid | PK, FK users |
| capacity | int | NOT NULL, CHECK > 0 |
| active_load | int | NOT NULL default 0, CHECK between 0 and capacity |

**orders**

| Column | Type | Constraints |
|---|---|---|
| id | uuid | PK |
| customer_id | uuid | NOT NULL, FK customers |
| restaurant_id | uuid | NOT NULL, FK restaurants |
| rider_id | uuid | NULL, FK riders |
| status | text | NOT NULL, CHECK in the six states in section 3 |
| payment_status | text | NOT NULL, PENDING / PAID / REFUND_REQUIRED |
| total | int | NOT NULL, CHECK > 0 |
| items | jsonb | NOT NULL |
| drop_lat, drop_lng | double precision | NOT NULL |
| idempotency_key | text | NOT NULL |
| request_hash | text | NOT NULL |
| version | int | NOT NULL default 1, +1 on each change |
| created_at | timestamptz | NOT NULL |
| paid_at, accepted_at, ready_at, assigned_at, picked_up_at, delivered_at, cancelled_at | timestamptz | NULL |

Unique: `(customer_id, idempotency_key)`.

**offers**

| Column | Type | Constraints |
|---|---|---|
| id | uuid | PK, exposed as `offer_id` |
| order_id | uuid | NOT NULL, FK orders |
| rider_id | uuid | NOT NULL, FK riders |
| status | text | PENDING / ACCEPTED / EXPIRED / CANCELLED |
| expires_at | timestamptz | NOT NULL |
| created_at | timestamptz | NOT NULL |

**webhook_events**

| Column | Type | Constraints |
|---|---|---|
| id | text | PK, the webhook `id` |
| order_id | uuid | NOT NULL, FK orders |
| received_at | timestamptz | NOT NULL |

### Indexes

| Index | Used by |
|---|---|
| UNIQUE offers(order_id) WHERE status='PENDING' | one live offer per order |
| UNIQUE offers(order_id) WHERE status='ACCEPTED' | one winner per order |
| offers(rider_id) WHERE status='PENDING' | rider's offers, capacity check |
| offers(expires_at) WHERE status='PENDING' | sweeper |
| offers(order_id, rider_id) | skip recently tried riders |
| orders(created_at) WHERE status='READY' AND rider_id IS NULL | sweeper |
| orders(customer_id, created_at) | support lookup |

### ER diagram

```mermaid
erDiagram
  users ||--o| customers : is
  users ||--o| restaurants : is
  users ||--o| riders : is
  customers ||--o{ orders : places
  restaurants ||--o{ orders : receives
  riders |o--o{ orders : delivers
  orders ||--o{ offers : has
  riders ||--o{ offers : receives
  orders ||--o{ webhook_events : paid_by
```

### Redis keys

| Key | Type | Purpose |
|---|---|---|
| `riders:geo` | GEO | latest position per rider |
| `riders:lastseen` | sorted set | rider id scored by last ping time |
| `channel:order:{id}` | pub/sub | status and assignment events |
| `channel:rider:{id}` | pub/sub | location events |
| `bull:dispatch:*` | BullMQ | queue data |

## 3. Order state machine

| From | To | Who | Condition |
|---|---|---|---|
| (new) | PLACED | customer | valid request |
| PLACED | ACCEPTED | owning restaurant | payment_status = PAID |
| ACCEPTED | READY | owning restaurant | starts dispatch |
| READY | PICKED_UP | assigned rider | rider_id matches |
| PICKED_UP | DELIVERED | assigned rider | releases capacity |

**Cancellation (A):**

- Customer: only while PLACED.
- Restaurant: while PLACED or ACCEPTED.
- Admin: any state except DELIVERED and CANCELLED.
- Cancelling closes pending offers and releases the rider's capacity. A paid order becomes REFUND_REQUIRED.

DELIVERED and CANCELLED are final. Every other transition returns 409. Each change locks the order row first, so two requests cannot both succeed.

A rider accepting an offer does **not** change the status. The order stays READY with `rider_id` set until pickup.

## 4. API

Auth is `Authorization: Bearer <JWT>`. The token holds user id and role. Ownership is checked on the server.

### Error format

```
{"error": {"code": "ILLEGAL_TRANSITION", "message": "...", "details": {}}}
```

| HTTP | Meaning |
|---|---|
| 400 | invalid input or signature |
| 401 | missing or bad token |
| 403 | wrong role or not your resource |
| 404 | not found |
| 409 | state conflict |
| 422 | request is well formed but does not match stored data |
| 429 | rate limited |
| 500 | unexpected error, no internal details |

### Order JSON

```
{"id", "status", "total", "payment_status", "customer_id", "restaurant_id",
 "rider_id", "items", "drop": {"lat","lng"}, "created_at"}
```

`id`, `status` and `total` are required by the spec. The rest are **(A)**.

### Endpoints

Request and response fields not shown in the official brief are **(A)**. All can also return 400, 401 or 500 where relevant.

| Endpoint | Roles | Request | Success | Errors |
|---|---|---|---|---|
| `POST /api/auth/register` (A) | public, not admin | `{name,email,password,role,lat,lng}` | 201 `{user,token}` | 409 |
| `POST /api/auth/login` (A) | public | `{email,password}` | 200 `{token}` | 401, 429 |
| `POST /api/orders` | customer | header `Idempotency-Key`; `{restaurant_id, items:[{name,qty,price}], drop?:{lat,lng}}` | 201 Order | 404, 409 |
| `GET /api/orders/:id` | owner customer, owner restaurant, assigned rider, admin | none | 200 Order | 403, 404 |
| `POST /api/orders/:id/status` | see section 3 | `{status}` | 200 Order | 403, 404, 409 |
| `GET /api/orders/:id/track` | owner customer, admin | none | 200 SSE stream | 403, 404 |
| `POST /api/riders/:id/location` | that rider | `{lat,lng}` | 204 | 403 |
| `GET /api/riders/:id/offers` | that rider | none | 200 `{"offers":[{"offer_id","order_id"}]}` | 403 |
| `POST /api/riders/:id/offers/:offerId/accept` | that rider | empty | 200 Order | 403, 404, 409 |
| `POST /api/payments/webhook` | signature only | see section 6 | 200 `{received:true}` | 400, 404, 422 |
| `POST /api/support/ask` | customer | `{question, order_id?}` | 200 `{answer,order_id,status,delay_reason}` | 403, 404, 429 |
| `GET /api/admin/delays` (A) | admin | none | 200 `{delays:[{order_id,status,delay_reason,...}], truncated}` | 403 |
| `POST /api/eval/actors` | public, only if env flag on | as in the official brief | 200 as in the official brief | 404 if off |
| `GET /docs` | public | none | OpenAPI UI | none |
| `GET /health` (A) | public | none | 200 | 503 |

Notes:

- The total is calculated on the server from the items **(A)**. There is no menu requirement, so item prices come from the client.
- If `drop` is missing, use the customer's stored location.
- Eval actors get locations close to `near`. Riders count as offline until their first ping. Limit the counts per request (A).
- The admin account comes from a seed script (A).

## 5. Dispatch

### Flow

1. The order becomes READY. After the commit, add a `dispatch(orderId)` job.
2. The worker searches `riders:geo` around the restaurant: 5 km radius **(A)**, nearest first, up to 200.
3. It drops riders not seen in the last 60s.
4. It creates one offer with `expires_at = now + 30s`.
5. It adds a delayed `expire(offerId)` job for 30s.

One offer per order at a time. A rider's free slots are `capacity - active_load - pending offers`.

### Transaction A: create an offer

All transactions use READ COMMITTED with explicit row locks.

```
BEGIN
  SELECT * FROM orders WHERE id = $order FOR UPDATE
  stop unless status = 'READY', rider_id IS NULL, and no PENDING offer
  for each candidate, nearest first, not offered this order in the last 2 min:
    SELECT capacity, active_load FROM riders
      WHERE user_id = $rider FOR UPDATE SKIP LOCKED
    skip if no row
    count this rider's unexpired PENDING offers
    if active_load + pending < capacity:
      INSERT offer
      stop loop
COMMIT
```

The rider row lock stops two workers from using the same free slot. `SKIP LOCKED` means workers do not queue behind each other. The cost: a rider who is briefly locked may be skipped.

### Transaction B: accept

```
BEGIN
  read order_id from the offer (check it belongs to this rider)
  SELECT * FROM orders WHERE id = $order FOR UPDATE

  UPDATE offers SET status = 'ACCEPTED'
    WHERE id = $offer AND rider_id = $rider
      AND status = 'PENDING' AND expires_at > clock_timestamp()

  UPDATE riders SET active_load = active_load + 1
    WHERE user_id = $rider AND active_load < capacity

  UPDATE orders SET rider_id = $rider, assigned_at = now(), version = version + 1
    WHERE id = $order AND status = 'READY' AND rider_id IS NULL
COMMIT
```

If any UPDATE changes 0 rows, ROLLBACK and return 409: `OFFER_EXPIRED`, `CAPACITY_FULL` or `ORDER_UNAVAILABLE`. If the same rider repeats an accept that already succeeded, return 200.

### Transaction C: timeout

```
BEGIN
  lock the order row
  UPDATE offers SET status = 'EXPIRED'
    WHERE id = $offer AND status = 'PENDING' AND expires_at <= clock_timestamp()
COMMIT
if a row changed: add a new dispatch job
```

### Why there is no double assignment

- Accept and timeout lock the same order row, so they run one after the other.
- Their time conditions are opposites, so an offer cannot be both accepted and expired.
- `clock_timestamp()` gives the time after any lock wait. `now()` would give the transaction start time.
- A late accept gets 409 `OFFER_EXPIRED`, even if the timeout job has not run.
- The unique indexes and the `active_load` check are a second line of defence.
- Lock order is always order, then rider. This avoids deadlocks.

### Retries and capacity release

- No rider found: do nothing. The sweeper tries again.
- After 2 minutes a rider may be offered the same order again.
- DELIVERED or CANCELLED with a rider: `active_load - 1` in the same transaction as the status change. The state machine ensures this happens once.

### Recovery after restart

A repeating BullMQ job runs every 3s:

1. Expire overdue PENDING offers using transaction C.
2. Queue a dispatch for READY orders with no rider and no pending offer.

This covers lost jobs and a crash between the database commit and adding a job. Duplicate jobs are harmless because transaction A re-checks everything.

## 6. Idempotency and webhooks

### Order creation

1. Require `Idempotency-Key`, otherwise 400.
2. Hash the validated body.
3. `INSERT ... ON CONFLICT (customer_id, idempotency_key) DO NOTHING`.
4. If nothing was inserted, load the existing order. Same hash: return it with 201 (A). Different hash: 409 `IDEMPOTENCY_KEY_REUSED`.

The unique constraint also handles two requests arriving together.

### Payment webhook

1. Read the **raw bytes** on this route, before any JSON parser.
2. Parse `t` and `v1` from `X-Signature`.
3. Reject if `t` differs from server time by more than 300s (A).
4. Compute HMAC-SHA256 of `"<t>.<raw body>"` with the secret.
5. Compare with a timing-safe function, after checking the lengths match. Failure: 400.
6. Parse and validate the JSON.
7. In one transaction:
   - lock the order (404 if missing)
   - insert the event id `ON CONFLICT DO NOTHING`; if it exists, return 200 and change nothing
   - if `amount` differs from `total`, roll back and return 422
   - if the order is CANCELLED, set REFUND_REQUIRED
   - else if PENDING, set PAID

Payment does not accept the order by itself. It allows the restaurant to accept it (A).

## 7. Location, tracking and ETA

### Ingestion

- Check that the token's rider id matches `:id`.
- In one Redis pipeline: `GEOADD`, update `lastseen`, publish to the rider channel.
- No PostgreSQL write per ping.

**Scaling:** 100 riders pinging every 5s is 20 writes/s. 5,000 riders (A) would be about 1,000 pings/s. Next steps would be splitting GEO keys by city zone and running more API instances.

### 60s offline detection

- Dispatch always filters on `lastseen`, so correctness does not depend on cleanup.
- Every 10s a Lua script removes stale riders from both keys in one atomic step.
- A rider who goes offline after accepting keeps the order (A). It shows up in ops delays.

### SSE

1. Check access.
2. Subscribe to the order channel, and the rider channel if assigned.
3. Send a `snapshot` event from the database: status, rider location, ETA, version.
4. Send `status`, `location` and `eta` events. Subscribe to the rider channel when a rider is assigned.
5. Send a heartbeat every 15s. Close after DELIVERED or CANCELLED.

Subscribing before the snapshot avoids missed events. Status events carry `version`, so old ones are ignored. On reconnect the client gets a fresh snapshot. Old events are not replayed. Events are published only after the database commit.

### ETA (A)

`travel = straight-line distance × 1.3 / 20 km/h`

| Situation | ETA |
|---|---|
| no rider | null |
| before pickup | max(rider to restaurant, remaining prep) + restaurant to customer |
| after pickup | rider to customer |
| delivered or cancelled | null |

Prep time is 15 minutes from `accepted_at`, and 0 once READY. If the location is older than 60s, send the last known position with `stale: true` and a null ETA.

Limit: with two orders, the ETA ignores the other drop.

## 8. AI support

### Tools

Tool names are placeholders **(A)**. Replace them with the official names if given.

| Tool | Returns |
|---|---|
| `get_order_status` | status, payment status, timestamps |
| `get_rider_location` | last position, age, ETA |
| `get_delay_reason` | reason code and the facts behind it |

### Access and grounding

- The server binds the customer id from the JWT. The model cannot choose a user.
- Check ownership of `order_id` before calling the model. If missing, use the latest order.
- Tools are read-only.
- `status` and `delay_reason` in the response come from code, not from model text.
- The prompt says to answer only from tool results.
- If the answer names a different status or no tool was called, use the template answer. This check reduces mistakes but cannot catch every false sentence.

### Delay reasons (rules in code, first match wins, thresholds are A)

| Code | Rule |
|---|---|
| NOT_DELAYED | delivered or cancelled |
| PAYMENT_PENDING | unpaid for more than 2 min |
| RESTAURANT_NOT_ACCEPTED | PLACED, paid for more than 5 min |
| FOOD_PREPARING | ACCEPTED for more than 15 min |
| NO_RIDER_AVAILABLE | READY with no rider for more than 2 min |
| RIDER_OFFLINE | assigned rider silent for 60s |
| PICKUP_DELAYED | assigned more than 10 min, not picked up |
| DELIVERY_DELAYED | picked up more than 30 min ago |
| NOT_DELAYED | none of the above |

### Model failure

8s timeout, one retry, at most 3 tool rounds. Then return 200 with a template answer built from the same data.

## 9. Configuration, deployment and tests

### Environment variables

| Name | Purpose |
|---|---|
| `PORT` | HTTP port |
| `DATABASE_URL` | PostgreSQL |
| `REDIS_URL` | Redis |
| `JWT_SECRET` | token signing |
| `PAYMENT_WEBHOOK_SECRET` | `whsec_aiopen_r2_test` on the test deployment |
| `EVAL_HOOKS_ENABLED` | `true` to expose eval actors |
| `LLM_API_KEY`, `LLM_MODEL` | AI support |

Validate all of them at startup. Commit `.env.example`, never `.env`.

### Deployment

- One long-running container with managed PostgreSQL and Redis. Choose from the free tiers in the official brief.
- Run migrations before the server starts.
- Check that the host does not sleep, or the worker stops.
- Check Redis command limits: BullMQ, the sweeper and pings use commands all day.
- Set Redis eviction to `noeviction`.
- Keep it live until 31 Jan.

### Rate limiting

Apply it to login and support only, so the test simulator is not blocked.

### Tests

| Test | Expected |
|---|---|
| many accepts on one offer | one assignment |
| one rider, more accepts than capacity | load never exceeds capacity |
| accept racing timeout | exactly one outcome |
| worker restarted mid-dispatch | order is picked up again |
| same Idempotency-Key in parallel | one order |
| forged, old and repeated webhooks | no unwanted change |
| every illegal transition | 409 |
| other customer's order | 403 |
| model unavailable | grounded template answer |

`  scripts/           simulate.ts, check-integrity.ts`: 200 orders and 100 moving riders. Also try 300 orders in 2 minutes, then check for double assignment and over-capacity in SQL.

## 10. Trade-offs

| Chosen | Rejected | Why |
|---|---|---|
| One service | microservices | faster to build and deploy |
| PostgreSQL row locks | Redis distributed locks | the lock and the data stay in one transaction |
| Redis GEO | PostGIS writes per ping | cheap frequent updates |
| One offer at a time | broadcast to many riders | simple and fair, but slower when riders ignore offers |
| 3s sweeper | outbox table | less code, a few seconds of delay after a crash |
| SSE | WebSocket | tracking is one direction only |
| Plain SQL | ORM | locking is easy to read and explain |
| Rules for delay reasons | model classification | repeatable and testable |
| No batching or surge | bonus features | finish mandatory items first |

## 11. Unclear points to confirm

1. Request bodies for orders, status and location are not in the official brief. The automated tests will expect exact fields, so check the official brief first.
2. Are there required AI tool names? None are listed.
3. How is the total calculated, and in what unit is `amount`?
4. Should a repeated webhook return 200 or an error? This design returns 200 with no change.
5. Which status code should a replayed order request return?
6. Should payment move the order to ACCEPTED automatically?
7. What are the official cancellation rules and dispatch radius?
8. Do the tests send the JWT in a header for SSE? This design assumes so.
