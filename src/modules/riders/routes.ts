import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppEnv } from "../../config/env.js";
import type { Database } from "../../db/pool.js";
import type { LocationStore } from "../../location/store.js";
import type { RealtimeBus } from "../../realtime/bus.js";
import { estimateEtaSeconds } from "../../realtime/eta.js";
import { AppError } from "../auth/errors.js";
import { createAuthGuard } from "../auth/jwt.js";

const locationSchema = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
  ts: z.number().optional(),
});

export function registerRiderRoutes(
  app: FastifyInstance,
  deps: {
    db: Database;
    env: AppEnv;
    locationStore: LocationStore;
    realtimeBus: RealtimeBus;
  },
): void {
  const { db, env, locationStore, realtimeBus } = deps;

  app.post(
    "/api/riders/:id/location",
    {
      preHandler: createAuthGuard(env.JWT_SECRET, ["rider", "admin"]),
      schema: {
        tags: ["Riders"],
        summary: "Ingest rider GPS ping (every ~5s) into Redis GEO store",
        params: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string" } },
        },
        body: {
          type: "object",
          required: ["lat", "lng"],
          properties: {
            lat: { type: "number" },
            lng: { type: "number" },
            ts: { type: "number" },
          },
        },
      },
    },
    async (request, reply) => {
      const { id: riderId } = request.params as { id: string };
      const user = request.authUser!;
      if (user.role === "rider" && user.id !== riderId) {
        throw new AppError(403, "FORBIDDEN", "Riders can only update their own location");
      }

      const parsed = locationSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError(400, "VALIDATION_ERROR", "Invalid location payload", {
          issues: parsed.error.issues,
        });
      }

      const { lat, lng, ts } = parsed.data;
      const nowMs = ts ? (ts < 10_000_000_000 ? ts * 1000 : ts) : Date.now();

      // Hot write path: Redis GEO + last_seen ZSET.
      await locationStore.updateLocation(riderId, lat, lng, nowMs);

      // Lightweight DB online heartbeat update (only flips/refreshes metadata).
      await db.query(
        `UPDATE riders
         SET is_online = TRUE, lat = $2, lng = $3, last_seen_at = NOW(), updated_at = NOW()
         WHERE id = $1`,
        [riderId, lat, lng],
      );

      // Fan out live rider location + recalculated ETA to active orders assigned to this rider.
      const activeOrders = await db.query<{
        id: string;
        status: string;
        pickup_lat: number;
        pickup_lng: number;
        dropoff_lat: number;
        dropoff_lng: number;
      }>(
        `SELECT id, status, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
         FROM orders
         WHERE rider_id = $1 AND status IN ('READY', 'PICKED_UP')`,
        [riderId],
      );

      for (const order of activeOrders.rows) {
        const etaSeconds = estimateEtaSeconds({
          status: order.status,
          pickupLat: Number(order.pickup_lat),
          pickupLng: Number(order.pickup_lng),
          dropoffLat: Number(order.dropoff_lat),
          dropoffLng: Number(order.dropoff_lng),
          riderLat: lat,
          riderLng: lng,
        });

        await db.query(
          `UPDATE orders SET eta_seconds = $2, updated_at = NOW() WHERE id = $1`,
          [order.id, etaSeconds],
        );

        await realtimeBus.publish(order.id, {
          type: "rider_location",
          orderId: order.id,
          timestamp: new Date(nowMs).toISOString(),
          data: { rider_id: riderId, lat, lng, eta_seconds: etaSeconds },
        });
      }

      return reply.send({
        ok: true,
        rider_id: riderId,
        lat,
        lng,
        updated_at_ms: nowMs,
        active_orders_updated: activeOrders.rows.length,
      });
    },
  );

  // Exact test hook contract: returns { offers: [{ offer_id, order_id, ... }] }
  app.get(
    "/api/riders/:id/offers",
    {
      preHandler: createAuthGuard(env.JWT_SECRET, ["rider", "admin"]),
      schema: {
        tags: ["Riders"],
        summary: "List active pending dispatch offers for a rider",
        params: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string" } },
        },
      },
    },
    async (request, reply) => {
      const { id: riderId } = request.params as { id: string };
      const user = request.authUser!;
      if (user.role === "rider" && user.id !== riderId) {
        throw new AppError(403, "FORBIDDEN", "Riders can only view their own offers");
      }

      const res = await db.query<{
        id: string;
        order_id: string;
        distance_km: number | null;
        is_batched: boolean;
        expires_at: string;
      }>(
        `SELECT id, order_id, distance_km, is_batched, expires_at
         FROM dispatch_offers
         WHERE rider_id = $1 AND status = 'PENDING' AND expires_at > NOW()
         ORDER BY created_at ASC`,
        [riderId],
      );

      return reply.send({
        offers: res.rows.map((row) => ({
          offer_id: row.id,
          order_id: row.order_id,
          distance_km: row.distance_km != null ? Number(row.distance_km) : null,
          is_batched: Boolean(row.is_batched),
          expires_at: row.expires_at,
        })),
      });
    },
  );

  app.post(
    "/api/riders/:id/offers/:offerId/accept",
    {
      preHandler: createAuthGuard(env.JWT_SECRET, ["rider", "admin"]),
      schema: {
        tags: ["Riders"],
        summary: "Atomically accept a dispatch offer (race-safe, capacity-safe, timeout-safe)",
        params: {
          type: "object",
          required: ["id", "offerId"],
          properties: {
            id: { type: "string" },
            offerId: { type: "string" },
          },
        },
      },
    },
    async (request, reply) => {
      const { id: riderId, offerId } = request.params as { id: string; offerId: string };
      const user = request.authUser!;
      if (user.role === "rider" && user.id !== riderId) {
        throw new AppError(403, "FORBIDDEN", "Riders can only accept their own offers");
      }

      const result = await db.withTransaction(async (client) => {
        // 1. Lock offer row first.
        const offerRes = await client.query<{
          id: string;
          order_id: string;
          rider_id: string;
          status: string;
          expires_at: string | Date;
          is_expired: boolean;
        }>(
          `SELECT id, order_id, rider_id, status, expires_at, (expires_at <= NOW()) AS is_expired
           FROM dispatch_offers
           WHERE id = $1
           FOR UPDATE`,
          [offerId],
        );

        if (offerRes.rows.length === 0) {
          throw new AppError(404, "OFFER_NOT_FOUND", `Offer '${offerId}' not found`);
        }
        const offer = offerRes.rows[0]!;

        if (offer.rider_id !== riderId) {
          throw new AppError(403, "FORBIDDEN", "This offer does not belong to you");
        }
        if (offer.status === "ACCEPTED") {
          return { alreadyAccepted: true, orderId: offer.order_id, offerId: offer.id, etaSeconds: null };
        }
        if (offer.status === "EXPIRED" || offer.is_expired) {
          await client.query(
            `UPDATE dispatch_offers SET status = 'EXPIRED', responded_at = NOW()
             WHERE id = $1 AND status = 'PENDING'`,
            [offerId],
          );
          throw new AppError(409, "OFFER_EXPIRED", "This offer has expired and moved to the next rider");
        }
        if (offer.status !== "PENDING") {
          throw new AppError(409, "OFFER_NOT_AVAILABLE", `Offer is already ${offer.status}`);
        }

        // 2. Lock rider row and enforce strict capacity limit.
        const riderRes = await client.query<{
          id: string;
          capacity: number;
          active_orders: number;
          lat: number | null;
          lng: number | null;
        }>(
          `SELECT id, capacity, active_orders, lat, lng
           FROM riders
           WHERE id = $1
           FOR UPDATE`,
          [riderId],
        );
        if (riderRes.rows.length === 0) {
          throw new AppError(404, "RIDER_NOT_FOUND", `Rider '${riderId}' not found`);
        }
        const rider = riderRes.rows[0]!;
        if (rider.active_orders >= rider.capacity) {
          throw new AppError(
            409,
            "RIDER_AT_CAPACITY",
            `Rider has reached maximum capacity (${rider.capacity})`,
            { active_orders: rider.active_orders, capacity: rider.capacity },
          );
        }

        // 3. Lock order row and enforce zero double-assignment.
        const orderRes = await client.query<{
          id: string;
          status: string;
          rider_id: string | null;
          pickup_lat: number;
          pickup_lng: number;
          dropoff_lat: number;
          dropoff_lng: number;
        }>(
          `SELECT id, status, rider_id, pickup_lat, pickup_lng, dropoff_lat, dropoff_lng
           FROM orders
           WHERE id = $1
           FOR UPDATE`,
          [offer.order_id],
        );
        if (orderRes.rows.length === 0) {
          throw new AppError(404, "ORDER_NOT_FOUND", `Order '${offer.order_id}' not found`);
        }
        const order = orderRes.rows[0]!;

        if (order.rider_id !== null) {
          await client.query(
            `UPDATE dispatch_offers SET status = 'CANCELLED', responded_at = NOW() WHERE id = $1`,
            [offerId],
          );
          throw new AppError(
            409,
            "ORDER_ALREADY_ASSIGNED",
            "Order has already been assigned to another rider",
          );
        }
        if (order.status !== "READY") {
          throw new AppError(
            409,
            "ORDER_NOT_READY",
            `Order is in status '${order.status}' and cannot be accepted`,
          );
        }

        const riderLoc = await locationStore.getLocation(riderId);
        const etaSeconds = estimateEtaSeconds({
          status: "READY",
          pickupLat: Number(order.pickup_lat),
          pickupLng: Number(order.pickup_lng),
          dropoffLat: Number(order.dropoff_lat),
          dropoffLng: Number(order.dropoff_lng),
          riderLat: riderLoc?.lat ?? rider.lat,
          riderLng: riderLoc?.lng ?? rider.lng,
        });

        // 4. Commit offer accept + order assignment + rider active_orders increment atomically.
        await client.query(
          `UPDATE dispatch_offers
           SET status = 'ACCEPTED', responded_at = NOW()
           WHERE id = $1`,
          [offerId],
        );
        await client.query(
          `UPDATE dispatch_offers
           SET status = 'CANCELLED', responded_at = NOW()
           WHERE order_id = $1 AND id <> $2 AND status = 'PENDING'`,
          [order.id, offerId],
        );
        await client.query(
          `UPDATE orders
           SET rider_id = $2, eta_seconds = $3, updated_at = NOW()
           WHERE id = $1`,
          [order.id, riderId, etaSeconds],
        );
        await client.query(
          `UPDATE riders
           SET active_orders = active_orders + 1, updated_at = NOW()
           WHERE id = $1`,
          [riderId],
        );
        await client.query(
          `INSERT INTO order_events (order_id, event_type, actor_id, actor_role, metadata)
           VALUES ($1, 'RIDER_ASSIGNED', $2, 'rider', $3::jsonb)`,
          [order.id, riderId, JSON.stringify({ offer_id: offerId, eta_seconds: etaSeconds })],
        );

        return { alreadyAccepted: false, orderId: order.id, offerId, etaSeconds };
      });

      if (!result.alreadyAccepted) {
        await realtimeBus.publish(result.orderId, {
          type: "rider_assigned",
          orderId: result.orderId,
          timestamp: new Date().toISOString(),
          data: {
            rider_id: riderId,
            offer_id: result.offerId,
            eta_seconds: result.etaSeconds,
          },
        });
      }

      return reply.send({
        accepted: true,
        offer_id: result.offerId,
        order_id: result.orderId,
        rider_id: riderId,
        eta_seconds: result.etaSeconds,
      });
    },
  );
}
