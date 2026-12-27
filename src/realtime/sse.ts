import type { FastifyInstance } from "fastify";
import type { AppEnv } from "../config/env.js";
import type { Database } from "../db/pool.js";
import type { LocationStore } from "../location/store.js";
import { AppError } from "../modules/auth/errors.js";
import { createAuthGuard } from "../modules/auth/jwt.js";
import type { OrderRow } from "../modules/orders/service.js";
import type { RealtimeBus, TrackingEvent } from "./bus.js";

function formatSseMessage(event: TrackingEvent): string {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

export function registerRealtimeRoutes(
  app: FastifyInstance,
  deps: {
    db: Database;
    env: AppEnv;
    locationStore: LocationStore;
    realtimeBus: RealtimeBus;
  },
): void {
  const { db, env, locationStore, realtimeBus } = deps;

  app.get(
    "/api/orders/:id/track",
    {
      preHandler: createAuthGuard(env.JWT_SECRET),
      schema: {
        tags: ["Tracking"],
        summary: "Subscribe to live order tracking via Server-Sent Events (SSE)",
        params: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string" } },
        },
        querystring: {
          type: "object",
          properties: {
            token: {
              type: "string",
              description: "Optional JWT token for browser EventSource clients",
            },
          },
        },
      },
    },
    async (request, reply) => {
      const { id: orderId } = request.params as { id: string };
      const orderRes = await db.query<OrderRow>(
        `SELECT * FROM orders WHERE id = $1`,
        [orderId],
      );
      if (orderRes.rows.length === 0) {
        throw new AppError(404, "ORDER_NOT_FOUND", `Order '${orderId}' not found`);
      }

      const order = orderRes.rows[0]!;
      const user = request.authUser!;
      if (user.role === "customer" && order.customer_id !== user.id) {
        throw new AppError(403, "FORBIDDEN", "Customers can only track their own orders");
      }
      if (user.role === "restaurant" && order.restaurant_id !== user.id) {
        throw new AppError(403, "FORBIDDEN", "Restaurants can only track their own orders");
      }

      const riderLoc = order.rider_id
        ? await locationStore.getLocation(order.rider_id)
        : null;

      reply.hijack();
      reply.raw.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      reply.raw.flushHeaders?.();

      const snapshot: TrackingEvent = {
        type: "snapshot",
        orderId,
        timestamp: new Date().toISOString(),
        data: {
          order_id: order.id,
          status: order.status,
          payment_status: order.payment_status,
          rider_id: order.rider_id,
          eta_seconds: order.eta_seconds != null ? Number(order.eta_seconds) : null,
          rider_location: riderLoc
            ? { lat: riderLoc.lat, lng: riderLoc.lng, updated_at_ms: riderLoc.updatedAtMs }
            : null,
        },
      };

      reply.raw.write(formatSseMessage(snapshot));

      const unsubscribe = realtimeBus.subscribe(orderId, (event) => {
        if (!reply.raw.destroyed && !reply.raw.writableEnded) {
          reply.raw.write(formatSseMessage(event));
        }
      });

      const heartbeat = setInterval(() => {
        if (!reply.raw.destroyed && !reply.raw.writableEnded) {
          reply.raw.write(`: heartbeat ${Date.now()}\n\n`);
        }
      }, 15_000);
      heartbeat.unref?.();

      const cleanup = () => {
        clearInterval(heartbeat);
        unsubscribe();
        if (!reply.raw.writableEnded) {
          reply.raw.end();
        }
      };

      request.raw.on("close", cleanup);
      request.raw.on("error", cleanup);
    },
  );
}
