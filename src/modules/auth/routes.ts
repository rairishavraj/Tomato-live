import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppEnv } from "../../config/env.js";
import type { Database } from "../../db/pool.js";
import type { LocationStore } from "../../location/store.js";
import { AppError } from "../auth/errors.js";
import { signToken, type UserRole } from "../auth/jwt.js";
import { hashPassword, verifyPassword } from "./password.js";
import { getPermissionsForRole } from "./rbac.js";

const signupSchema = z.object({
  name: z.string().trim().min(2).max(120),
  email: z.string().trim().toLowerCase().email().max(180),
  password: z.string().min(6).max(128),
  role: z.enum(["customer", "restaurant", "rider", "admin"]).default("customer"),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
  capacity: z.number().int().min(1).max(10).optional(),
});

const signinSchema = z.object({
  email: z.string().trim().toLowerCase().email().max(180),
  password: z.string().min(1).max(128),
});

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
    "/api/auth/signup",
    {
      schema: {
        tags: ["Auth & RBAC"],
        summary: "Register a new customer, restaurant, or rider account",
        body: {
          type: "object",
          required: ["name", "email", "password"],
          properties: {
            name: { type: "string", minLength: 2 },
            email: { type: "string", format: "email" },
            password: { type: "string", minLength: 6 },
            role: { type: "string", enum: ["customer", "restaurant", "rider"] },
            lat: { type: "number" },
            lng: { type: "number" },
            capacity: { type: "integer", minimum: 1, maximum: 10 },
          },
        },
      },
    },
    async (request, reply) => {
      const parsed = signupSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError(400, "VALIDATION_ERROR", "Invalid signup request", {
          issues: parsed.error.issues,
        });
      }

      const { name, email, password, role, lat, lng, capacity } = parsed.data;

      // Prevent privilege escalation via public signup.
      if (role === "admin") {
        throw new AppError(
          403,
          "FORBIDDEN",
          "Self-registration as admin is not permitted",
        );
      }

      const existing = await db.query<{ id: string }>(
        `SELECT id FROM users WHERE LOWER(email) = LOWER($1)`,
        [email],
      );
      if (existing.rows.length > 0) {
        throw new AppError(
          409,
          "EMAIL_ALREADY_EXISTS",
          "An account with this email already exists",
        );
      }

      const id = `${role}_${randomUUID().slice(0, 8)}`;
      const passwordHash = hashPassword(password);

      await db.withTransaction(async (client) => {
        await client.query(
          `INSERT INTO users (id, name, role, email, password_hash)
           VALUES ($1, $2, $3, $4, $5)`,
          [id, name, role, email, passwordHash],
        );

        if (role === "restaurant") {
          await client.query(
            `INSERT INTO restaurants (id, name, lat, lng)
             VALUES ($1, $2, $3, $4)`,
            [id, name, lat ?? 12.9716, lng ?? 77.5946],
          );
        }

        if (role === "rider") {
          const cap = capacity ?? 2;
          const rLat = lat ?? 12.9716;
          const rLng = lng ?? 77.5946;
          await client.query(
            `INSERT INTO riders (id, name, capacity, is_online, lat, lng, last_seen_at)
             VALUES ($1, $2, $3, TRUE, $4, $5, NOW())`,
            [id, name, cap, rLat, rLng],
          );
        }
      });

      if (role === "rider") {
        await locationStore.updateLocation(id, lat ?? 12.9716, lng ?? 77.5946, Date.now());
      }

      const token = signToken(
        { id, role: role as UserRole, name },
        env.JWT_SECRET,
        env.JWT_EXPIRES_IN,
      );

      return reply.code(201).send({
        user: {
          id,
          name,
          email,
          role,
          permissions: getPermissionsForRole(role as UserRole),
        },
        token,
      });
    },
  );

  app.post(
    "/api/auth/signin",
    {
      schema: {
        tags: ["Auth & RBAC"],
        summary: "Sign in with email and password to obtain a JWT",
        body: {
          type: "object",
          required: ["email", "password"],
          properties: {
            email: { type: "string", format: "email" },
            password: { type: "string" },
          },
        },
      },
    },
    async (request, reply) => {
      const parsed = signinSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError(400, "VALIDATION_ERROR", "Invalid signin request", {
          issues: parsed.error.issues,
        });
      }

      const { email, password } = parsed.data;
      const res = await db.query<{
        id: string;
        name: string;
        email: string;
        role: UserRole;
        password_hash: string | null;
      }>(
        `SELECT id, name, email, role, password_hash
         FROM users
         WHERE LOWER(email) = LOWER($1)
         LIMIT 1`,
        [email],
      );

      const user = res.rows[0];
      if (!user || !verifyPassword(password, user.password_hash)) {
        throw new AppError(401, "INVALID_CREDENTIALS", "Invalid email or password");
      }

      const token = signToken(
        { id: user.id, role: user.role, name: user.name },
        env.JWT_SECRET,
        env.JWT_EXPIRES_IN,
      );

      return reply.send({
        user: {
          id: user.id,
          name: user.name,
          email: user.email,
          role: user.role,
          permissions: getPermissionsForRole(user.role),
        },
        token,
      });
    },
  );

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
