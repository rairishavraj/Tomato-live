import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppEnv } from "../../config/env.js";
import { AppError } from "../auth/errors.js";
import { createAuthGuard } from "../auth/jwt.js";
import { assertOrderAccess, createPermissionGuard } from "../auth/rbac.js";
import type { OrderService } from "./service.js";
import type { OrderStatus } from "./state-machine.js";

const createOrderSchema = z.object({
  restaurant_id: z.string().min(1),
  items: z
    .array(
      z.object({
        name: z.string().min(1),
        qty: z.number().int().positive(),
        price: z.number().nonnegative(),
      }),
    )
    .min(1),
  dropoff: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  delivery_fee: z.number().nonnegative().optional(),
});

const statusUpdateSchema = z.object({
  status: z.enum(["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"]),
  reason: z.string().max(300).optional(),
});

export function registerOrderRoutes(
  app: FastifyInstance,
  deps: { env: AppEnv; orderService: OrderService },
): void {
  const { env, orderService } = deps;

  app.post(
    "/api/orders",
    {
      preHandler: createPermissionGuard(env.JWT_SECRET, ["order:create"]),
      schema: {
        tags: ["Orders"],
        summary: "Create a new order (requires Idempotency-Key header)",
        headers: {
          type: "object",
          properties: {
            "idempotency-key": { type: "string" },
          },
        },
        body: {
          type: "object",
          required: ["restaurant_id", "items", "dropoff"],
          properties: {
            restaurant_id: { type: "string" },
            items: {
              type: "array",
              minItems: 1,
              items: {
                type: "object",
                required: ["name", "qty", "price"],
                properties: {
                  name: { type: "string" },
                  qty: { type: "integer", minimum: 1 },
                  price: { type: "number", minimum: 0 },
                },
              },
            },
            dropoff: {
              type: "object",
              required: ["lat", "lng"],
              properties: {
                lat: { type: "number" },
                lng: { type: "number" },
              },
            },
            delivery_fee: { type: "number", minimum: 0 },
          },
        },
      },
    },
    async (request, reply) => {
      const idempotencyKey = request.headers["idempotency-key"];
      if (typeof idempotencyKey !== "string" || !idempotencyKey.trim()) {
        throw new AppError(
          400,
          "MISSING_IDEMPOTENCY_KEY",
          "Idempotency-Key header is required for creating orders",
        );
      }

      const parsed = createOrderSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError(400, "VALIDATION_ERROR", "Invalid order payload", {
          issues: parsed.error.issues,
        });
      }

      const { order, replayed } = await orderService.createOrder({
        customerId: request.authUser!.id,
        restaurantId: parsed.data.restaurant_id,
        items: parsed.data.items,
        dropoff: parsed.data.dropoff,
        deliveryFee: parsed.data.delivery_fee,
        idempotencyKey: idempotencyKey.trim(),
      });

      if (replayed) {
        reply.header("x-idempotent-replay", "true");
      }
      return reply.code(replayed ? 200 : 201).send(order);
    },
  );

  app.get(
    "/api/orders/:id",
    {
      preHandler: createAuthGuard(env.JWT_SECRET),
      schema: {
        tags: ["Orders"],
        summary: "Get order details, timeline events, and live rider location",
        params: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string" } },
        },
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const order = await orderService.getOrder(id);
      assertOrderAccess(request.authUser!, order, "read");
      return reply.send(order);
    },
  );

  app.post(
    "/api/orders/:id/status",
    {
      preHandler: createAuthGuard(env.JWT_SECRET),
      schema: {
        tags: ["Orders"],
        summary: "Transition an order through its state machine",
        params: {
          type: "object",
          required: ["id"],
          properties: { id: { type: "string" } },
        },
        body: {
          type: "object",
          required: ["status"],
          properties: {
            status: {
              type: "string",
              enum: ["PLACED", "ACCEPTED", "READY", "PICKED_UP", "DELIVERED", "CANCELLED"],
            },
            reason: { type: "string" },
          },
        },
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string };
      const parsed = statusUpdateSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError(400, "VALIDATION_ERROR", "Invalid status payload", {
          issues: parsed.error.issues,
        });
      }

      const updated = await orderService.transitionStatus(
        id,
        parsed.data.status as OrderStatus,
        request.authUser!,
        parsed.data.reason,
      );
      return reply.send(updated);
    },
  );
}
