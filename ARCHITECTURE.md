# Tomato Live — Architecture

## High-Level Design

Tomato Live is a modular single-deployable backend that separates the HTTP API, asynchronous dispatch worker, rider location hot path, and realtime SSE gateway.

```mermaid
flowchart LR
    C[Customer] -->|POST /api/orders| API[Fastify API]
    P[Payment Provider] -->|HMAC Webhook| API
    Res[Restaurant] -->|POST /api/orders/:id/status| API
    R[Rider] -->|5s GPS Ping| API
    R -->|POST /offers/:offerId/accept| API
    C -->|GET /orders/:id/track SSE| GW[SSE Tracking Gateway]

    API -->|ACID Tx + Outbox| PG[(PostgreSQL)]
    API -->|GEOADD + ZADD| RED[(Redis GEO / PubSub)]
    W[Async Dispatch Worker] -->|FOR UPDATE SKIP LOCKED| PG
    W -->|GEOSEARCH| RED
    W -->|Publish Events| GW
    API -->|Publish Events| GW
    AI[Support Tool Agent] -->|Read-Only Tools| PG
    AI -->|Rider Location| RED
```

## Key Engineering Decisions

### 1. Preventing Double Assignment (3 Defense Layers)
1. **Partial Unique Index (DB hard invariant):**
   ```sql
   CREATE UNIQUE INDEX idx_one_accepted_offer_per_order
     ON dispatch_offers (order_id) WHERE status = 'ACCEPTED';
   ```
   Even under arbitrary application bugs or concurrent nodes, PostgreSQL physically forbids two accepted offers for the same order.
2. **Row-Level Locks on Accept:**
   `POST /api/riders/:id/offers/:offerId/accept` runs in a single ACID transaction locking:
   - `dispatch_offers` row (`FOR UPDATE`) — checks ownership, `PENDING` status, and `expires_at > NOW()`.
   - `riders` row (`FOR UPDATE`) — verifies `active_orders < capacity` (backed by `CHECK (active_orders <= capacity)`).
   - `orders` row (`FOR UPDATE`) — verifies `status = 'READY'` and `rider_id IS NULL`.
3. **Async Transactional Outbox:**
   Moving an order to `READY` inserts a `dispatch_jobs` row in the same transaction. Dispatch workers claim jobs with `FOR UPDATE SKIP LOCKED`, making horizontal worker scaling safe.

### 2. What Happens When a Rider Accepts After the 30s Timeout?
- Every offer carries `expires_at = NOW() + 30 seconds` and schedules a delayed `CHECK_OFFER_TIMEOUT` job.
- When the timeout fires, the worker marks the offer `EXPIRED` (only if still `PENDING` and `expires_at <= NOW()`) and immediately enqueues the next `DISPATCH` attempt to the next nearest eligible rider.
- If the slow rider calls `/accept` after 30s — even before the timeout job has run — the accept transaction checks `expires_at <= NOW()`, marks it `EXPIRED`, and returns `409 OFFER_EXPIRED`.

### 3. Scaling High-Frequency Rider Location Writes
- Incoming `POST /api/riders/:id/location` writes straight to Redis:
  - `GEOADD tomato:riders:geo lng lat riderId` (O(log N))
  - `ZADD tomato:riders:last_seen nowMs riderId` (O(log N))
- Nearest-rider dispatch queries use Redis `GEOSEARCH` with expanding radii (`3km → 6km → 10km`).
- An offline sweeper runs every 5s using `ZRANGEBYSCORE` to evict riders silent for `> 60s` and flip `riders.is_online = FALSE` in PostgreSQL.

### 4. Payment Webhook Security
- Fastify captures the exact raw JSON body before parsing so HMAC-SHA256 matches byte-for-byte.
- Signatures are verified with `crypto.timingSafeEqual`.
- Timestamps outside `±300s` are rejected to prevent replay attacks (`401 WEBHOOK_TIMESTAMP_EXPIRED`).
- Processed event IDs are stored in `webhook_events(event_id PRIMARY KEY)` so duplicate deliveries return `200 { duplicate: true }` with no side effects.

### 5. Grounded AI Support
- `POST /api/support/ask` always executes four read-only tools first:
  1. `get_order_snapshot`
  2. `get_order_events`
  3. `get_rider_location_and_eta`
  4. `classify_delay_reason`
- If `GEMINI_API_KEY` is configured, Gemini synthesizes a concise answer strictly from those tool results; otherwise a deterministic grounded responder produces the exact factual answer. No status is ever hallucinated.
