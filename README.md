# Tomato Live

Order dispatch and live tracking backend for Tomato Live. See `SPEC.md` and `ARCHITECTURE.md` for requirements and system design.

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```
2. Copy `.env.example` to `.env` and fill in local values:
   ```bash
   cp .env.example .env
   ```
3. Run checks:
   ```bash
   npm run typecheck
   npm run lint
   npm test
   ```
4. Build and start:
   ```bash
   npm run build
   npm start
   ```

## Environment variables (`.env.example`)

| Variable | Purpose |
|---|---|
| `PORT` | HTTP server port (default `3000`) |
| `DATABASE_URL` | PostgreSQL connection string |
| `REDIS_URL` | Redis connection string |
| `JWT_SECRET` | Secret used to sign and verify JWTs |
| `EVAL_HOOKS_ENABLED` | Set to `true` to enable `POST /api/eval/actors` |

## Test logins

Not yet seeded (planned in Step 5 of `SETUP_PLAN.md`).

## Feature status

| Feature | Status |
|---|---|
| Project setup, TypeScript strict, lint, Vitest | Done |
| Env validation, Docker Compose, DB & Redis clients | Pending |
| Users, customers, restaurants, riders migration | Pending |
| Shared error format | Pending |
| Auth (register, login, JWT, roles, admin seed) | Pending |
| Eval actors (`POST /api/eval/actors`) | Pending |
| Health (`/health`) and OpenAPI docs (`/docs`) | Pending |
| Orders, dispatch, locations, tracking, payments, AI support | Out of scope for Task 1 |

## AI usage log

| Date | Tool | Task | What was generated | What was checked or changed by hand |
|---|---|---|---|---|
| 2026-12-21 | Antigravity | Task 1 / Step 1: Project scaffold | `package.json`, `tsconfig.json`, `eslint.config.mjs`, `vitest.config.ts`, `.gitignore`, `.env.example`, `README.md`, `src/app.ts`, `src/server.ts`, `tests/unit/smoke.test.ts`, and initial folder structure | Verified `typecheck`, `lint`, `test`, `build`, and `start` pass against strict TypeScript and `AGENTS.md` rules. |
