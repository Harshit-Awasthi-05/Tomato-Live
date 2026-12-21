# Tomato Live

Order dispatch and live tracking backend for Tomato Live.

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env` and fill in local values (replace the `JWT_SECRET` placeholder with a real random secret of at least 32 characters in any real or deployed environment):
   ```bash
   cp .env.example .env
   ```
3. Start PostgreSQL and Redis:
   ```bash
   docker compose up -d
   ```
4. Run database migrations:
   ```bash
   npm run migrate
   ```
5. Run checks:
   ```bash
   npm run typecheck
   npm run lint
   npm test
   ```
6. Build and start:
   ```bash
   npm run build
   npm start
   ```

## Configuration

| Variable | Purpose |
|---|---|
| `PORT` | HTTP server port (default `3000`) |
| `DATABASE_URL` | PostgreSQL connection string |
| `REDIS_URL` | Redis connection string |
| `JWT_SECRET` | Secret used to sign and verify JWTs (min 32 chars; `.env.example` uses a placeholder) |
| `EVAL_HOOKS_ENABLED` | Set to `true` to enable `POST /api/eval/actors` |

## Assumptions

- Money values are stored as integers.
- Dispatch uses a 5 km search radius around the restaurant.
- `JWT_SECRET` requires at least 32 characters.

## Test logins

Not yet seeded.

## Feature status

| Feature | Status |
|---|---|
| Project setup, TypeScript strict, lint, Vitest | Done |
| Env validation, Docker Compose, DB & Redis clients | Done |
| Users, customers, restaurants, riders migration | Done |
| Shared error format | Done |
| Auth (register, login, JWT, roles, admin seed) | Pending |
| Eval actors (`POST /api/eval/actors`) | Pending |
| Health (`/health`) and OpenAPI docs (`/docs`) | Pending |
| Orders, dispatch, locations, tracking, payments, AI support | Out of scope for Task 1 |

## Required API contract

| Endpoint | Method | Status |
|---|---|---|
| `/api/orders` | `POST` | Pending |
| `/api/orders/:id/status` | `POST` | Pending |
| `/api/riders/:id/location` | `POST` | Pending |
| `/api/riders/:id/offers/:offerId/accept` | `POST` | Pending |
| `/api/orders/:id` | `GET` | Pending |
| `/api/orders/:id/track` | `GET` | Pending |
| `/docs` | `GET` | Pending |

## AI usage log

| Date | Tool | Task | What was generated | What was checked or changed by hand |
|---|---|---|---|---|
| 2026-12-21 | Antigravity | Task 1 / Step 1: Project scaffold | `package.json`, `tsconfig.json`, `eslint.config.mjs`, `vitest.config.ts`, `.gitignore`, `.env.example`, `README.md`, `src/app.ts`, `src/server.ts`, `tests/unit/smoke.test.ts`, and initial folder structure | Verified `typecheck`, `lint`, `test`, `build`, and `start` pass against strict TypeScript and `AGENTS.md` rules. |
| 2026-12-21 | Antigravity | Task 1 / Step 2: Env, Docker Compose, PG & Redis | `docker-compose.yml`, `src/config/env.ts`, `src/db/pg.ts`, `src/db/redis.ts`, `src/server.ts`, `tests/unit/env.test.ts`, `README.md` | Added 32-char `JWT_SECRET` minimum, PG pool `max: 10` & error handler, Redis fail-fast timeouts & error handler, graceful shutdown, and `PORT=0`/`PORT=abc` env tests. |
| 2026-12-21 | Antigravity | Task 1 / Step 3: Schema migration & runner | `migrations/001_users_and_actors.sql`, `src/db/migrate.ts`, `src/db/migrate-cli.ts`, `package.json`, `tests/unit/migrate.test.ts`, `tests/integration/migrate.test.ts`, `README.md` | Added `pg_advisory_xact_lock`, SHA-256 checksum immutability check, `DEFAULT gen_random_uuid()` on `users.id`, and real-Postgres integration tests on `tomato_live_test`. |
| 2026-12-21 | Antigravity | Task 1 / Step 4: Shared error format | `src/common/errors.ts`, `src/app.ts`, `tests/unit/errors.test.ts`, `package.json`, `README.md` | Added Express 5 app, `100kb` JSON limit, `404`/`400`/`413`/`500` error envelope without stack traces or echoed values, `x-powered-by` disabled, and unit tests. |
| 2026-12-21 | Antigravity | Fix README layout and remove internal doc references | `README.md` | Removed references to internal spec/planning docs; added `Configuration`, `Assumptions`, and `Required API contract` sections to match the fixed layout. |
