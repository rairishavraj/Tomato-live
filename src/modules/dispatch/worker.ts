import { randomUUID } from "node:crypto";
import type { AppEnv } from "../../config/env.js";
import type { Database } from "../../db/pool.js";
import type { LocationStore } from "../../location/store.js";
import type { RealtimeBus } from "../../realtime/bus.js";
import { haversineKm } from "../../realtime/eta.js";

interface DispatchJobRow {
  id: string;
  order_id: string;
  job_type: "DISPATCH" | "CHECK_OFFER_TIMEOUT";
  offer_id: string | null;
  attempt: number;
}

interface CandidateRiderRow {
  id: string;
  capacity: number;
  active_orders: number;
  is_online: boolean;
}

interface ActiveOrderCoords {
  rider_id: string;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
}

export interface DispatchWorkerOptions {
  db: Database;
  env: AppEnv;
  locationStore: LocationStore;
  realtimeBus: RealtimeBus;
  logger?: {
    info: (obj: unknown, msg?: string) => void;
    warn: (obj: unknown, msg?: string) => void;
    error: (obj: unknown, msg?: string) => void;
  };
}

export class DispatchWorker {
  private timer: NodeJS.Timeout | null = null;
  private processing = false;
  private wakeRequested = false;
  private stopped = false;

  constructor(private readonly opts: DispatchWorkerOptions) {}

  start(): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => {
      void this.tick();
    }, this.opts.env.DISPATCH_POLL_MS);
    this.timer.unref?.();
  }

  stop(): void {
    this.stopped = true;
    this.wakeRequested = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /**
   * Non-blocking signal to process newly enqueued dispatch jobs quickly
   * while remaining completely outside the HTTP request lifecycle.
   */
  wake(): void {
    if (this.stopped) return;
    this.wakeRequested = true;
    setImmediate(() => {
      if (!this.stopped) void this.tick();
    });
  }

  async tick(): Promise<number> {
    if (this.stopped) return 0;
    if (this.processing) {
      this.wakeRequested = true;
      return 0;
    }
    this.processing = true;
    let totalProcessed = 0;

    try {
      do {
        if (this.stopped) break;
        this.wakeRequested = false;
        const count = await this.processBatch();
        totalProcessed += count;
      } while (this.wakeRequested && !this.stopped);
    } catch (err) {
      if (!this.stopped) {
        this.opts.logger?.error({ err }, "Dispatch worker tick error");
      }
    } finally {
      this.processing = false;
    }

    return totalProcessed;
  }

  private async processBatch(): Promise<number> {
    const { db, env } = this.opts;

    // Claim due jobs atomically; safe across multiple worker replicas via SKIP LOCKED.
    const jobs = await db.withTransaction(async (client) => {
      const res = await client.query<DispatchJobRow>(
        `WITH due AS (
           SELECT id
           FROM dispatch_jobs
           WHERE status = 'PENDING' AND run_at <= NOW()
           ORDER BY run_at ASC, id ASC
           LIMIT $1
           FOR UPDATE SKIP LOCKED
         )
         UPDATE dispatch_jobs j
         SET status = 'PROCESSING', locked_at = NOW(), updated_at = NOW()
         FROM due
         WHERE j.id = due.id
         RETURNING j.id::text, j.order_id, j.job_type, j.offer_id, j.attempt`,
        [env.DISPATCH_BATCH_SIZE],
      );
      return res.rows;
    });

    for (const job of jobs) {
      try {
        if (job.job_type === "DISPATCH") {
          await this.handleDispatchJob(job);
        } else if (job.job_type === "CHECK_OFFER_TIMEOUT") {
          await this.handleTimeoutJob(job);
        }
        await db.query(
          `UPDATE dispatch_jobs SET status = 'DONE', updated_at = NOW() WHERE id = $1`,
          [job.id],
        );
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.opts.logger?.error({ err, jobId: job.id, orderId: job.order_id }, "Dispatch job failed");
        await db.query(
          `UPDATE dispatch_jobs
           SET status = 'FAILED', last_error = $2, updated_at = NOW()
           WHERE id = $1`,
          [job.id, message.slice(0, 500)],
        );
      }
    }

    return jobs.length;
  }

  private async handleDispatchJob(job: DispatchJobRow): Promise<void> {
    const { db, env, locationStore, realtimeBus } = this.opts;

    const orderRes = await db.query<{
      id: string;
      status: string;
      rider_id: string | null;
      pickup_lat: number;
      pickup_lng: number;
      dropoff_lat: number;
      dropoff_lng: number;
      surge_multiplier: number;
    }>(
      `SELECT id, status, rider_id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, surge_multiplier
       FROM orders WHERE id = $1`,
      [job.order_id],
    );

    if (orderRes.rows.length === 0) return;
    const order = orderRes.rows[0]!;
    if (order.status !== "READY" || order.rider_id !== null) {
      return;
    }

    // Do not stack a second concurrent pending offer for the same order.
    const pendingRes = await db.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt
       FROM dispatch_offers
       WHERE order_id = $1 AND status = 'PENDING' AND expires_at > NOW()`,
      [order.id],
    );
    if (Number(pendingRes.rows[0]?.cnt ?? 0) > 0) {
      return;
    }

    // Exclude riders who already received an offer for this order.
    const prevOffersRes = await db.query<{ rider_id: string }>(
      `SELECT DISTINCT rider_id FROM dispatch_offers WHERE order_id = $1`,
      [order.id],
    );
    const excluded = new Set(prevOffersRes.rows.map((r) => r.rider_id));

    let chosen: {
      riderId: string;
      distanceKm: number;
      score: number;
      isBatched: boolean;
    } | null = null;

    // Expanding radius search in Redis GEO (e.g. 3km -> 6km -> 10km).
    for (const radiusKm of env.DISPATCH_RADII_KM) {
      const nearby = await locationStore.findNearby(
        Number(order.pickup_lat),
        Number(order.pickup_lng),
        radiusKm,
        60,
      );
      const candidates = nearby.filter((n) => !excluded.has(n.riderId));
      if (candidates.length === 0) continue;

      const candidateIds = candidates.map((c) => c.riderId);
      const ridersRes = await db.query<CandidateRiderRow>(
        `SELECT id, capacity, active_orders, is_online
         FROM riders
         WHERE id = ANY($1::text[]) AND is_online = TRUE AND active_orders < capacity`,
        [candidateIds],
      );
      if (ridersRes.rows.length === 0) continue;

      const riderMap = new Map(ridersRes.rows.map((r) => [r.id, r]));

      // Bonus: load active orders for riders carrying 1+ orders to check 2-order route batching.
      const busyIds = ridersRes.rows.filter((r) => r.active_orders > 0).map((r) => r.id);
      const activeOrdersByRider = new Map<string, ActiveOrderCoords[]>();
      if (busyIds.length > 0) {
        const activeRes = await db.query<ActiveOrderCoords>(
          `SELECT rider_id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
           FROM orders
           WHERE rider_id = ANY($1::text[]) AND status IN ('READY', 'PICKED_UP')`,
          [busyIds],
        );
        for (const ao of activeRes.rows) {
          const list = activeOrdersByRider.get(ao.rider_id) ?? [];
          list.push(ao);
          activeOrdersByRider.set(ao.rider_id, list);
        }
      }

      const scored: Array<{
        riderId: string;
        distanceKm: number;
        score: number;
        isBatched: boolean;
      }> = [];

      for (const cand of candidates) {
        const r = riderMap.get(cand.riderId);
        if (!r) continue;

        let isBatched = false;
        let loadPenalty = 0;

        if (r.active_orders > 0) {
          const existing = activeOrdersByRider.get(r.id) ?? [];
          const compatible = existing.some((ao) => {
            const pickupDetour = haversineKm(
              Number(ao.pickup_lat),
              Number(ao.pickup_lng),
              Number(order.pickup_lat),
              Number(order.pickup_lng),
            );
            const dropoffDetour = haversineKm(
              Number(ao.dropoff_lat),
              Number(ao.dropoff_lng),
              Number(order.dropoff_lat),
              Number(order.dropoff_lng),
            );
            return pickupDetour <= env.BATCH_DETOUR_KM && dropoffDetour <= env.BATCH_DETOUR_KM;
          });
          if (!compatible) {
            // Do not batch unrelated routes when rider already has an order.
            continue;
          }
          isBatched = true;
          // Small bonus for efficient batching on the same route, minus mild load weight.
          loadPenalty = 0.25 * r.active_orders;
        }

        // Surge-aware score: lower is better.
        const surgeWeight = Number(order.surge_multiplier ?? 1) > 1 ? 0.9 : 1.0;
        const score = Number(((cand.distanceKm + loadPenalty) * surgeWeight).toFixed(4));
        scored.push({
          riderId: r.id,
          distanceKm: Number(cand.distanceKm.toFixed(4)),
          score,
          isBatched,
        });
      }

      if (scored.length > 0) {
        scored.sort((a, b) => a.score - b.score);
        chosen = scored[0]!;
        break;
      }
    }

    if (!chosen) {
      // Retry dispatch in 3 seconds if no rider is currently free or online.
      // After 20 attempts (~1 min), allow re-offering previously timed-out riders.
      const nextAttempt = job.attempt + 1;
      await db.query(
        `INSERT INTO dispatch_jobs (order_id, job_type, attempt, status, run_at)
         VALUES ($1, 'DISPATCH', $2, 'PENDING', NOW() + INTERVAL '3 seconds')`,
        [order.id, nextAttempt],
      );
      if (nextAttempt === 2 || nextAttempt % 5 === 0) {
        await db.query(
          `INSERT INTO order_events (order_id, event_type, actor_role, metadata)
           VALUES ($1, 'DISPATCH_NO_RIDER', 'system', $2::jsonb)`,
          [order.id, JSON.stringify({ attempt: job.attempt })],
        );
      }
      return;
    }

    const offerId = `off_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const timeoutSeconds = env.OFFER_TIMEOUT_SECONDS;

    const created = await db.withTransaction(async (client) => {
      // Re-verify order is still unassigned inside the transaction.
      const checkOrder = await client.query<{ status: string; rider_id: string | null }>(
        `SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE`,
        [order.id],
      );
      if (
        checkOrder.rows.length === 0 ||
        checkOrder.rows[0]!.status !== "READY" ||
        checkOrder.rows[0]!.rider_id !== null
      ) {
        return false;
      }

      await client.query(
        `INSERT INTO dispatch_offers (
          id, order_id, rider_id, status, attempt, distance_km, score, is_batched, expires_at
        ) VALUES (
          $1, $2, $3, 'PENDING', $4, $5, $6, $7, NOW() + ($8 || ' seconds')::interval
        )`,
        [
          offerId,
          order.id,
          chosen!.riderId,
          job.attempt,
          chosen!.distanceKm,
          chosen!.score,
          chosen!.isBatched,
          String(timeoutSeconds),
        ],
      );

      await client.query(
        `INSERT INTO dispatch_jobs (order_id, job_type, offer_id, attempt, status, run_at)
         VALUES ($1, 'CHECK_OFFER_TIMEOUT', $2, $3, 'PENDING', NOW() + ($4 || ' seconds')::interval)`,
        [order.id, offerId, job.attempt, String(timeoutSeconds)],
      );

      await client.query(
        `INSERT INTO order_events (order_id, event_type, actor_role, metadata)
         VALUES ($1, 'OFFER_CREATED', 'system', $2::jsonb)`,
        [
          order.id,
          JSON.stringify({
            offer_id: offerId,
            rider_id: chosen!.riderId,
            distance_km: chosen!.distanceKm,
            attempt: job.attempt,
            is_batched: chosen!.isBatched,
          }),
        ],
      );

      return true;
    });

    if (created) {
      await realtimeBus.publish(order.id, {
        type: "offer_created",
        orderId: order.id,
        timestamp: new Date().toISOString(),
        data: {
          offer_id: offerId,
          rider_id: chosen.riderId,
          distance_km: chosen.distanceKm,
          attempt: job.attempt,
          is_batched: chosen.isBatched,
          expires_in_seconds: timeoutSeconds,
        },
      });
    }
  }

  private async handleTimeoutJob(job: DispatchJobRow): Promise<void> {
    if (!job.offer_id) return;
    const { db } = this.opts;

    let shouldRedispatch = false;

    await db.withTransaction(async (client) => {
      const expired = await client.query<{ id: string; order_id: string; rider_id: string }>(
        `UPDATE dispatch_offers
         SET status = 'EXPIRED', responded_at = NOW()
         WHERE id = $1 AND status = 'PENDING' AND expires_at <= NOW()
         RETURNING id, order_id, rider_id`,
        [job.offer_id],
      );

      if (expired.rowCount === 0) return;

      const orderRes = await client.query<{ status: string; rider_id: string | null }>(
        `SELECT status, rider_id FROM orders WHERE id = $1 FOR UPDATE`,
        [job.order_id],
      );

      if (
        orderRes.rows.length > 0 &&
        orderRes.rows[0]!.status === "READY" &&
        orderRes.rows[0]!.rider_id === null
      ) {
        await client.query(
          `INSERT INTO order_events (order_id, event_type, actor_role, metadata)
           VALUES ($1, 'OFFER_EXPIRED', 'system', $2::jsonb)`,
          [
            job.order_id,
            JSON.stringify({ offer_id: job.offer_id, rider_id: expired.rows[0]!.rider_id }),
          ],
        );
        await client.query(
          `INSERT INTO dispatch_jobs (order_id, job_type, attempt, status, run_at)
           VALUES ($1, 'DISPATCH', $2, 'PENDING', NOW())`,
          [job.order_id, job.attempt + 1],
        );
        shouldRedispatch = true;
      }
    });

    if (shouldRedispatch) {
      this.wake();
    }
  }
}
