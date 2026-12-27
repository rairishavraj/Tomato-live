import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppEnv } from "../../config/env.js";
import type { Database } from "../../db/pool.js";
import type { LocationStore } from "../../location/store.js";
import { AppError } from "../auth/errors.js";
import { signToken } from "../auth/jwt.js";

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500).default(0),
  restaurants: z.number().int().min(0).max(200).default(0),
  customers: z.number().int().min(0).max(500).default(0),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().min(1).max(10).default(2),
});

function jitterCoord(base: number, maxDeltaDeg = 0.008): number {
  return Number((base + (Math.random() - 0.5) * 2 * maxDeltaDeg).toFixed(6));
}

export function registerEvalRoutes(
  app: FastifyInstance,
  deps: { db: Database; env: AppEnv; locationStore: LocationStore },
): void {
  const { db, env, locationStore } = deps;

  app.post(
    "/api/eval/actors",
    {
      schema: {
        tags: ["Eval Hooks"],
        summary: "Seed riders, restaurants, and customers near a coordinate",
        body: {
          type: "object",
          required: ["near"],
          properties: {
            riders: { type: "integer", minimum: 0, maximum: 500 },
            restaurants: { type: "integer", minimum: 0, maximum: 200 },
            customers: { type: "integer", minimum: 0, maximum: 500 },
            near: {
              type: "object",
              required: ["lat", "lng"],
              properties: {
                lat: { type: "number" },
                lng: { type: "number" },
              },
            },
            rider_capacity: { type: "integer", minimum: 1, maximum: 10 },
          },
        },
      },
    },
    async (request, reply) => {
      if (!env.ENABLE_EVAL_HOOKS) {
        throw new AppError(
          403,
          "EVAL_HOOKS_DISABLED",
          "Eval hooks are disabled. Set ENABLE_EVAL_HOOKS=true to enable.",
        );
      }

      const parsed = evalActorsSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError(400, "VALIDATION_ERROR", "Invalid eval actors payload", {
          issues: parsed.error.issues,
        });
      }

      const {
        riders: riderCount,
        restaurants: restaurantCount,
        customers: customerCount,
        near,
        rider_capacity: riderCapacity,
      } = parsed.data;

      const batchTag = randomUUID().slice(0, 8);
      const createdRiders: Array<{ id: string; token: string; capacity: number; lat: number; lng: number }> = [];
      const createdRestaurants: Array<{ id: string; token: string; lat: number; lng: number }> = [];
      const createdCustomers: Array<{ id: string; token: string }> = [];

      const nowMs = Date.now();

      await db.withTransaction(async (client) => {
        for (let i = 0; i < riderCount; i++) {
          const id = `rider_${batchTag}_${i}`;
          const name = `Rider ${i + 1}`;
          const lat = jitterCoord(near.lat, 0.006);
          const lng = jitterCoord(near.lng, 0.006);

          await client.query(
            `INSERT INTO users (id, name, role) VALUES ($1, $2, 'rider')`,
            [id, name],
          );
          await client.query(
            `INSERT INTO riders (id, name, capacity, active_orders, is_online, lat, lng, last_seen_at)
             VALUES ($1, $2, $3, 0, TRUE, $4, $5, NOW())`,
            [id, name, riderCapacity, lat, lng],
          );

          createdRiders.push({
            id,
            token: signToken({ id, role: "rider", name }, env.JWT_SECRET, env.JWT_EXPIRES_IN),
            capacity: riderCapacity,
            lat,
            lng,
          });
        }

        for (let i = 0; i < restaurantCount; i++) {
          const id = `rest_${batchTag}_${i}`;
          const name = `Restaurant ${i + 1}`;
          const lat = jitterCoord(near.lat, 0.004);
          const lng = jitterCoord(near.lng, 0.004);

          await client.query(
            `INSERT INTO users (id, name, role) VALUES ($1, $2, 'restaurant')`,
            [id, name],
          );
          await client.query(
            `INSERT INTO restaurants (id, name, lat, lng) VALUES ($1, $2, $3, $4)`,
            [id, name, lat, lng],
          );

          createdRestaurants.push({
            id,
            token: signToken({ id, role: "restaurant", name }, env.JWT_SECRET, env.JWT_EXPIRES_IN),
            lat,
            lng,
          });
        }

        for (let i = 0; i < customerCount; i++) {
          const id = `cust_${batchTag}_${i}`;
          const name = `Customer ${i + 1}`;

          await client.query(
            `INSERT INTO users (id, name, role) VALUES ($1, $2, 'customer')`,
            [id, name],
          );

          createdCustomers.push({
            id,
            token: signToken({ id, role: "customer", name }, env.JWT_SECRET, env.JWT_EXPIRES_IN),
          });
        }
      });

      // Immediately register seeded riders in Redis GEO index so dispatch finds them.
      await Promise.all(
        createdRiders.map((r) => locationStore.updateLocation(r.id, r.lat, r.lng, nowMs)),
      );

      return reply.code(201).send({
        riders: createdRiders.map(({ id, token, capacity }) => ({ id, token, capacity })),
        restaurants: createdRestaurants.map(({ id, token }) => ({ id, token })),
        customers: createdCustomers,
      });
    },
  );
}
