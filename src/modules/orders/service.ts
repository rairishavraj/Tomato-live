import { createHash, randomUUID } from "node:crypto";
import type { Database } from "../../db/pool.js";
import type { LocationStore } from "../../location/store.js";
import type { RealtimeBus } from "../../realtime/bus.js";
import { estimateEtaSeconds } from "../../realtime/eta.js";
import { AppError } from "../auth/errors.js";
import type { AuthUser } from "../auth/jwt.js";
import {
  assertLegalTransition,
  type OrderStatus,
  type PaymentStatus,
} from "./state-machine.js";

export interface OrderItem {
  name: string;
  qty: number;
  price: number;
}

export interface OrderRow {
  id: string;
  customer_id: string;
  restaurant_id: string;
  rider_id: string | null;
  idempotency_key: string;
  payload_hash: string;
  status: OrderStatus;
  payment_status: PaymentStatus;
  items: OrderItem[];
  subtotal: number;
  surge_multiplier: number;
  total: number;
  pickup_lat: number;
  pickup_lng: number;
  dropoff_lat: number;
  dropoff_lng: number;
  eta_seconds: number | null;
  cancel_reason: string | null;
  placed_at: string | Date;
  accepted_at: string | Date | null;
  ready_at: string | Date | null;
  picked_up_at: string | Date | null;
  delivered_at: string | Date | null;
  cancelled_at: string | Date | null;
  updated_at: string | Date;
}

export interface CreateOrderInput {
  customerId: string;
  restaurantId: string;
  items: OrderItem[];
  dropoff: { lat: number; lng: number };
  idempotencyKey: string;
  deliveryFee?: number;
}

export interface OrderServiceDeps {
  db: Database;
  locationStore: LocationStore;
  realtimeBus: RealtimeBus;
  onDispatchEnqueued?: () => void;
}

function hashPayload(input: CreateOrderInput): string {
  const canonical = JSON.stringify({
    restaurantId: input.restaurantId,
    items: input.items,
    dropoff: {
      lat: Number(input.dropoff.lat.toFixed(6)),
      lng: Number(input.dropoff.lng.toFixed(6)),
    },
  });
  return createHash("sha256").update(canonical).digest("hex");
}

export async function computeSurgeMultiplier(
  db: Database,
): Promise<number> {
  const [demandRes, supplyRes] = await Promise.all([
    db.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM orders WHERE status IN ('READY', 'ACCEPTED') AND rider_id IS NULL`,
    ),
    db.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM riders WHERE is_online = TRUE AND active_orders < capacity`,
    ),
  ]);
  const demand = Number(demandRes.rows[0]?.cnt ?? 0);
  const supply = Math.max(1, Number(supplyRes.rows[0]?.cnt ?? 0));
  const ratio = demand / supply;
  if (ratio <= 1.0) return 1.0;
  if (ratio <= 1.5) return 1.15;
  if (ratio <= 2.5) return 1.3;
  return 1.5;
}

export function serializeOrder(row: OrderRow) {
  return {
    id: row.id,
    customer_id: row.customer_id,
    restaurant_id: row.restaurant_id,
    rider_id: row.rider_id,
    status: row.status,
    payment_status: row.payment_status,
    items: row.items,
    subtotal: Number(row.subtotal),
    surge_multiplier: Number(row.surge_multiplier),
    total: Number(row.total),
    pickup: { lat: Number(row.pickup_lat), lng: Number(row.pickup_lng) },
    dropoff: { lat: Number(row.dropoff_lat), lng: Number(row.dropoff_lng) },
    eta_seconds: row.eta_seconds != null ? Number(row.eta_seconds) : null,
    cancel_reason: row.cancel_reason,
    placed_at: row.placed_at,
    accepted_at: row.accepted_at,
    ready_at: row.ready_at,
    picked_up_at: row.picked_up_at,
    delivered_at: row.delivered_at,
    cancelled_at: row.cancelled_at,
    updated_at: row.updated_at,
  };
}

export class OrderService {
  constructor(private readonly deps: OrderServiceDeps) {}

  async createOrder(input: CreateOrderInput) {
    const { db, realtimeBus } = this.deps;
    const payloadHash = hashPayload(input);

    // Check existing order for idempotent replay before doing extra work.
    const existing = await db.query<OrderRow>(
      `SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2`,
      [input.customerId, input.idempotencyKey],
    );
    if (existing.rows.length > 0) {
      const row = existing.rows[0]!;
      if (row.payload_hash !== payloadHash) {
        throw new AppError(
          409,
          "IDEMPOTENCY_KEY_CONFLICT",
          "Idempotency-Key was already used with a different request payload",
        );
      }
      return { order: serializeOrder(row), replayed: true };
    }

    // Ensure restaurant exists and get its pickup coordinates.
    const restRes = await db.query<{ id: string; lat: number; lng: number }>(
      `SELECT id, lat, lng FROM restaurants WHERE id = $1`,
      [input.restaurantId],
    );
    if (restRes.rows.length === 0) {
      throw new AppError(404, "RESTAURANT_NOT_FOUND", `Restaurant '${input.restaurantId}' not found`);
    }
    const restaurant = restRes.rows[0]!;

    const subtotal = Number(
      input.items.reduce((acc, item) => acc + item.price * item.qty, 0).toFixed(2),
    );
    const surgeMultiplier = await computeSurgeMultiplier(db);
    const total = Number(((subtotal + (input.deliveryFee ?? 0)) * surgeMultiplier).toFixed(2));
    const etaSeconds = estimateEtaSeconds({
      status: "PLACED",
      pickupLat: restaurant.lat,
      pickupLng: restaurant.lng,
      dropoffLat: input.dropoff.lat,
      dropoffLng: input.dropoff.lng,
    });
    const orderId = `ord_${randomUUID().replace(/-/g, "").slice(0, 16)}`;

    let row: OrderRow;
    let replayed = false;

    try {
      row = await db.withTransaction(async (client) => {
        const inserted = await client.query<OrderRow>(
          `INSERT INTO orders (
            id, customer_id, restaurant_id, idempotency_key, payload_hash,
            status, payment_status, items, subtotal, surge_multiplier, total,
            pickup_lat, pickup_lng, dropoff_lat, dropoff_lng, eta_seconds
          ) VALUES (
            $1, $2, $3, $4, $5,
            'PLACED', 'PENDING', $6::jsonb, $7, $8, $9,
            $10, $11, $12, $13, $14
          )
          RETURNING *`,
          [
            orderId,
            input.customerId,
            input.restaurantId,
            input.idempotencyKey,
            payloadHash,
            JSON.stringify(input.items),
            subtotal,
            surgeMultiplier,
            total,
            restaurant.lat,
            restaurant.lng,
            input.dropoff.lat,
            input.dropoff.lng,
            etaSeconds,
          ],
        );

        await client.query(
          `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, metadata)
           VALUES ($1, 'ORDER_PLACED', NULL, 'PLACED', $2, 'customer', $3::jsonb)`,
          [orderId, input.customerId, JSON.stringify({ total, surge_multiplier: surgeMultiplier })],
        );

        return inserted.rows[0]!;
      });
    } catch (err: unknown) {
      // Handle race where two concurrent requests arrive with the same Idempotency-Key.
      const pgErr = err as { code?: string };
      if (pgErr?.code === "23505") {
        const retry = await db.query<OrderRow>(
          `SELECT * FROM orders WHERE customer_id = $1 AND idempotency_key = $2`,
          [input.customerId, input.idempotencyKey],
        );
        if (retry.rows.length > 0) {
          const existingRow = retry.rows[0]!;
          if (existingRow.payload_hash !== payloadHash) {
            throw new AppError(
              409,
              "IDEMPOTENCY_KEY_CONFLICT",
              "Idempotency-Key was already used with a different request payload",
            );
          }
          row = existingRow;
          replayed = true;
        } else {
          throw err;
        }
      } else {
        throw err;
      }
    }

    if (!replayed) {
      await realtimeBus.publish(row.id, {
        type: "status_changed",
        orderId: row.id,
        timestamp: new Date().toISOString(),
        data: { status: row.status, eta_seconds: row.eta_seconds },
      });
    }

    return { order: serializeOrder(row), replayed };
  }

  async getOrder(orderId: string) {
    const { db, locationStore } = this.deps;
    const orderRes = await db.query<OrderRow>(`SELECT * FROM orders WHERE id = $1`, [orderId]);
    if (orderRes.rows.length === 0) {
      throw new AppError(404, "ORDER_NOT_FOUND", `Order '${orderId}' not found`);
    }
    const row = orderRes.rows[0]!;

    const eventsRes = await db.query<{
      id: string;
      event_type: string;
      from_status: string | null;
      to_status: string | null;
      actor_id: string | null;
      actor_role: string | null;
      metadata: Record<string, unknown>;
      created_at: string;
    }>(
      `SELECT id::text, event_type, from_status, to_status, actor_id, actor_role, metadata, created_at
       FROM order_events WHERE order_id = $1 ORDER BY id ASC`,
      [orderId],
    );

    const riderLocation = row.rider_id
      ? await locationStore.getLocation(row.rider_id)
      : null;

    return {
      ...serializeOrder(row),
      rider_location: riderLocation
        ? { lat: riderLocation.lat, lng: riderLocation.lng, updated_at_ms: riderLocation.updatedAtMs }
        : null,
      events: eventsRes.rows,
    };
  }

  async transitionStatus(
    orderId: string,
    toStatus: OrderStatus,
    actor: AuthUser,
    reason?: string,
  ) {
    const { db, locationStore, realtimeBus } = this.deps;
    let shouldWakeDispatcher = false;

    const updated = await db.withTransaction(async (client) => {
      const res = await client.query<OrderRow>(
        `SELECT * FROM orders WHERE id = $1 FOR UPDATE`,
        [orderId],
      );
      if (res.rows.length === 0) {
        throw new AppError(404, "ORDER_NOT_FOUND", `Order '${orderId}' not found`);
      }
      const current = res.rows[0]!;

      assertLegalTransition({
        from: current.status,
        to: toStatus,
        paymentStatus: current.payment_status,
        riderId: current.rider_id,
        actorRole: actor.role,
        actorId: actor.id,
        orderCustomerId: current.customer_id,
        orderRestaurantId: current.restaurant_id,
      });

      const riderLoc = current.rider_id
        ? await locationStore.getLocation(current.rider_id)
        : null;

      const etaSeconds = estimateEtaSeconds({
        status: toStatus,
        pickupLat: Number(current.pickup_lat),
        pickupLng: Number(current.pickup_lng),
        dropoffLat: Number(current.dropoff_lat),
        dropoffLng: Number(current.dropoff_lng),
        riderLat: riderLoc?.lat,
        riderLng: riderLoc?.lng,
      });

      const tsColumn: Record<OrderStatus, string | null> = {
        PLACED: null,
        ACCEPTED: "accepted_at",
        READY: "ready_at",
        PICKED_UP: "picked_up_at",
        DELIVERED: "delivered_at",
        CANCELLED: "cancelled_at",
      };
      const col = tsColumn[toStatus];
      const tsUpdate = col ? `, ${col} = NOW()` : "";
      const cancelUpdate = toStatus === "CANCELLED" ? `, cancel_reason = $4` : "";
      const params: unknown[] =
        toStatus === "CANCELLED"
          ? [orderId, toStatus, etaSeconds, reason ?? null]
          : [orderId, toStatus, etaSeconds];

      const updateRes = await client.query<OrderRow>(
        `UPDATE orders
         SET status = $2, eta_seconds = $3, updated_at = NOW()${tsUpdate}${cancelUpdate}
         WHERE id = $1
         RETURNING *`,
        params,
      );
      const next = updateRes.rows[0]!;

      await client.query(
        `INSERT INTO order_events (order_id, event_type, from_status, to_status, actor_id, actor_role, metadata)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
        [
          orderId,
          `STATUS_${toStatus}`,
          current.status,
          toStatus,
          actor.id,
          actor.role,
          JSON.stringify(reason ? { reason } : {}),
        ],
      );

      // M4: Release rider capacity when order finishes or is cancelled after assignment.
      if ((toStatus === "DELIVERED" || toStatus === "CANCELLED") && current.rider_id) {
        await client.query(
          `UPDATE riders
           SET active_orders = GREATEST(0, active_orders - 1), updated_at = NOW()
           WHERE id = $1`,
          [current.rider_id],
        );
      }

      // Cancel any pending offers if order is cancelled.
      if (toStatus === "CANCELLED") {
        await client.query(
          `UPDATE dispatch_offers
           SET status = 'CANCELLED', responded_at = NOW()
           WHERE order_id = $1 AND status = 'PENDING'`,
          [orderId],
        );
      }

      // Transactional outbox: enqueue async dispatch in the SAME transaction as READY.
      if (toStatus === "READY" && !current.rider_id) {
        await client.query(
          `INSERT INTO dispatch_jobs (order_id, job_type, attempt, status, run_at)
           VALUES ($1, 'DISPATCH', 1, 'PENDING', NOW())`,
          [orderId],
        );
        shouldWakeDispatcher = true;
      }

      return next;
    });

    if (shouldWakeDispatcher) {
      this.deps.onDispatchEnqueued?.();
    }

    await realtimeBus.publish(updated.id, {
      type: "status_changed",
      orderId: updated.id,
      timestamp: new Date().toISOString(),
      data: {
        status: updated.status,
        eta_seconds: updated.eta_seconds,
        rider_id: updated.rider_id,
      },
    });

    return serializeOrder(updated);
  }
}
