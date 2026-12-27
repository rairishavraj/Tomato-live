# Tomato Live

Real-time order dispatch and live tracking backend built with **Node.js 20, TypeScript, Fastify, PostgreSQL, and Redis**.

- **Live Dashboard UI:** `GET /ui` (also served at `/` for browsers)
- **Sign In / Sign Up Page:** `GET /auth` (`/signin`, `/signup`)
- **API Docs (OpenAPI / Swagger UI):** `GET /docs`
- **Health Check:** `GET /health`
- **Architecture Deep Dive:** [ARCHITECTURE.md](./ARCHITECTURE.md)

## Live Web Console (`/ui`)

A zero-build, dark-mode dispatch and live tracking dashboard is served directly by Fastify at `/ui`:
- **Live Leaflet Map** displaying restaurants, moving riders, dropoffs, and route polylines
- **One-Click Demo Fleet Seeder** (`POST /api/eval/actors`)
- **Interactive Order Lifecycle** with idempotent replay check and browser-side Web Crypto HMAC-SHA256 webhook signing
- **Auto-Run Full Delivery** simulation (order → payment → dispatch → offer accept → live moving GPS pings → delivered)
- **Real-Time SSE Stream Monitor** (`GET /api/orders/:id/track?token=...`)
- **Grounded AI Support Console** (`POST /api/support/ask`) with expandable 4-tool execution trace

## Features

- **M1 Auth & Roles:** JWT authentication (`customer`, `restaurant`, `rider`, `admin`), Zod validation, uniform error envelope (`{ error: { code, message, details } }`).
- **M2 Order State Machine & Idempotency:** Strict transitions (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED`, plus `CANCELLED` rules). `Idempotency-Key` header prevents duplicate orders and rejects payload mismatches (`409 IDEMPOTENCY_KEY_CONFLICT`).
- **M3 High-Frequency Rider Locations:** GPS pings stored in Redis `GEO` (`GEOADD`/`GEOSEARCH`) with a `ZSET` last-seen index. Background sweeper marks riders silent for `>60s` offline and evicts them from dispatch.
- **M4 Concurrency-Safe Async Dispatch:** Transactional outbox (`dispatch_jobs`) claimed with `FOR UPDATE SKIP LOCKED` outside the HTTP request lifecycle. Offers expire in `30s` and automatically re-dispatch to the next nearest rider. Zero double assignment and strict capacity limits enforced via row locks + partial unique index.
- **M5 Live Tracking & ETA (SSE):** `GET /api/orders/:id/track` streams live `snapshot`, `status_changed`, `rider_assigned`, and `rider_location` events with recalculated Haversine ETA.
- **M6 Signed Payment Webhooks:** Raw-body HMAC-SHA256 verification (`X-Signature: t=<unix>,v1=<hex>`), replay window check, and idempotent `webhook_events` deduplication. Orders may only move to `ACCEPTED` after payment succeeds.
- **M7 Grounded AI Support:** `POST /api/support/ask` executes live read-only tool calls against orders, events, rider locations, and offer history to answer status/delay questions without inventing state. Includes ops delay classification (`PAYMENT_PENDING`, `KITCHEN_PREP_DELAY`, `DISPATCH_NO_RIDER`, `DISPATCH_RETRYING`, `RIDER_TRANSIT_DELAY`, `ON_TIME`).
- **Bonus:** Rate limiting (`@fastify/rate-limit`), surge-aware multiplier & scoring, and 2-order route batching when a rider has spare capacity and detour is within `BATCH_DETOUR_KM`.

## Local Quickstart (Zero External Setup)

When `DATABASE_URL` and `REDIS_URL` are left blank, Tomato Live runs **real embedded PostgreSQL (PGlite)** and an **in-memory Redis GEO/PubSub adapter** automatically.

```bash
cp .env.example .env
npm install
npm run dev
```

Visit `http://localhost:3000/docs` for interactive Swagger UI.

## Tests & Load Simulator

```bash
# Run integration tests (auth, state machine, webhook HMAC/replay, dispatch races, AI support)
npm test

# Typecheck & build
npm run typecheck && npm run build

# Run simulator (100 moving riders, 200 concurrent orders) against a running server
BASE_URL=http://localhost:3000 npm run simulate
```

## RBAC (Role-Based Access Control)

Tomato Live enforces centralized **permission-based + object-level RBAC** (`src/modules/auth/rbac.ts`):

| Role | Key Permissions |
|---|---|
| `customer` | Create orders, read/track/cancel own orders, ask AI support on own orders |
| `restaurant` | Read/track own orders, transition own orders to `ACCEPTED`/`READY`/`CANCELLED`, ask AI support on own orders |
| `rider` | Read/track assigned orders, update own location, list/accept own offers, transition assigned orders to `PICKED_UP`/`DELIVERED` |
| `admin` | Full cross-tenant access + `GET /api/admin/rbac/matrix` + `GET /api/admin/overview` |

Inspect the active JWT's resolved permissions anytime via `GET /api/auth/me`.

## Required API Contract & Test Hooks

| Endpoint | Purpose |
|---|---|
| `POST /api/eval/actors` | Seed riders, restaurants, customers near `{ lat, lng }` (requires `ENABLE_EVAL_HOOKS=true`) |
| `POST /api/orders` | Create order (requires `Idempotency-Key` header) |
| `GET /api/orders/:id` | Fetch order (`id`, `status`, `total`, events, rider location, ETA) |
| `POST /api/orders/:id/status` | Transition order status |
| `POST /api/payments/webhook` | Signed payment webhook (`whsec_aiopen_r2_test` on deployment) |
| `POST /api/riders/:id/location` | Ingest 5s rider GPS ping |
| `GET /api/riders/:id/offers` | Returns `{ offers: [{ offer_id, order_id, ... }] }` |
| `POST /api/riders/:id/offers/:offerId/accept` | Atomic, timeout-safe, capacity-safe offer accept |
| `GET /api/orders/:id/track` | SSE live tracking stream (accepts Bearer header or `?token=` query param) |
| `POST /api/support/ask` | Grounded AI support + delay reason classification |

## SSE Example

```bash
curl -N -H "Authorization: Bearer <customer_token>" \
  http://localhost:3000/api/orders/<order_id>/track
```

Browser `EventSource`:
```js
const es = new EventSource(`${BASE_URL}/api/orders/${orderId}/track?token=${token}`);
es.addEventListener("rider_location", (e) => console.log(JSON.parse(e.data)));
es.addEventListener("status_changed", (e) => console.log(JSON.parse(e.data)));
```

## Deploying to Railway

1. Create a Railway project from this GitHub repository (uses `Dockerfile` + `railway.json`).
2. Add **PostgreSQL** and **Redis** services in the same Railway project.
3. Configure environment variables on the API service:
   - `NODE_ENV=production`
   - `DATABASE_URL=${{Postgres.DATABASE_URL}}`
   - `REDIS_URL=${{Redis.REDIS_URL}}`
   - `JWT_SECRET=<strong-random-secret>`
   - `PAYMENT_WEBHOOK_SECRET=whsec_aiopen_r2_test`
   - `ENABLE_EVAL_HOOKS=true`
4. Verify `/health` reports `db.mode: "postgres"` and `location_store.mode: "redis"`.
