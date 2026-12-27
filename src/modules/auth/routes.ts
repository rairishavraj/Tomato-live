import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppEnv } from "../../config/env.js";
import type { Database } from "../../db/pool.js";
import type { LocationStore } from "../../location/store.js";
import { AppError } from "../auth/errors.js";
import { signToken, type UserRole } from "../auth/jwt.js";

const registerSchema = z.object({
  id: z.string().min(1).max(100).optional(),
  name: z.string().min(1).max(120),
  role: z.enum(["customer", "restaurant", "rider", "admin"]),
  email: z.string().email().optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  capacity: z.number().int().min(1).max(10).optional(),
});

export function registerAuthRoutes(
  app: FastifyInstance,
  deps: { db: Database; env: AppEnv; locationStore: LocationStore },
): void {
  const { db, env, locationStore } = deps;

  app.post(
    "/api/auth/token",
    {
      schema: {
        tags: ["Auth"],
        summary: "Issue a JWT for a demo/local actor",
        body: {
          type: "object",
          required: ["name", "role"],
          properties: {
            id: { type: "string" },
            name: { type: "string" },
            role: { type: "string", enum: ["customer", "restaurant", "rider", "admin"] },
            email: { type: "string" },
            lat: { type: "number" },
            lng: { type: "number" },
            capacity: { type: "integer", minimum: 1, maximum: 10 },
          },
        },
      },
    },
    async (request, reply) => {
      const parsed = registerSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError(400, "VALIDATION_ERROR", "Invalid token request", {
          issues: parsed.error.issues,
        });
      }
      const { name, role, email, lat, lng, capacity } = parsed.data;
      const id = parsed.data.id ?? `${role}_${randomUUID().slice(0, 8)}`;

      await db.withTransaction(async (client) => {
        await client.query(
          `INSERT INTO users (id, name, role, email)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name`,
          [id, name, role, email ?? null],
        );

        if (role === "restaurant") {
          await client.query(
            `INSERT INTO restaurants (id, name, lat, lng)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (id) DO NOTHING`,
            [id, name, lat ?? 12.9716, lng ?? 77.5946],
          );
        }

        if (role === "rider") {
          const cap = capacity ?? 2;
          const online = lat !== undefined && lng !== undefined;
          await client.query(
            `INSERT INTO riders (id, name, capacity, is_online, lat, lng, last_seen_at)
             VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $4 THEN NOW() ELSE NULL END)
             ON CONFLICT (id) DO NOTHING`,
            [id, name, cap, online, lat ?? null, lng ?? null],
          );
        }
      });

      if (role === "rider" && lat !== undefined && lng !== undefined) {
        await locationStore.updateLocation(id, lat, lng, Date.now());
      }

      const token = signToken(
        { id, role: role as UserRole, name },
        env.JWT_SECRET,
        env.JWT_EXPIRES_IN,
      );
      return reply.code(201).send({ id, role, name, token });
    },
  );
}
