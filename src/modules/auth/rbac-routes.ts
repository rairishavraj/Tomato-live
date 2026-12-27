import type { FastifyInstance } from "fastify";
import type { AppEnv } from "../../config/env.js";
import type { Database } from "../../db/pool.js";
import { computeSurgeMultiplier } from "../orders/service.js";
import { createAuthGuard } from "./jwt.js";
import {
  ALL_ROLES,
  ROLE_PERMISSIONS,
  createPermissionGuard,
  getPermissionsForRole,
} from "./rbac.js";

export function registerRbacRoutes(
  app: FastifyInstance,
  deps: { db: Database; env: AppEnv },
): void {
  const { db, env } = deps;

  app.get(
    "/api/auth/me",
    {
      preHandler: createAuthGuard(env.JWT_SECRET),
      schema: {
        tags: ["Auth & RBAC"],
        summary: "Inspect current JWT identity and resolved RBAC permissions",
      },
    },
    async (request) => {
      const user = request.authUser!;
      return {
        id: user.id,
        role: user.role,
        name: user.name ?? null,
        permissions: getPermissionsForRole(user.role),
      };
    },
  );

  app.get(
    "/api/admin/rbac/matrix",
    {
      preHandler: createPermissionGuard(env.JWT_SECRET, ["admin:rbac:read"]),
      schema: {
        tags: ["Admin"],
        summary: "Return the declarative role-to-permissions RBAC matrix (admin only)",
      },
    },
    async () => ({
      roles: ALL_ROLES,
      permissions: ROLE_PERMISSIONS,
    }),
  );

  app.get(
    "/api/admin/overview",
    {
      preHandler: createPermissionGuard(env.JWT_SECRET, ["admin:overview:read"]),
      schema: {
        tags: ["Admin"],
        summary: "Live dispatch operations overview (admin only)",
      },
    },
    async () => {
      const [ordersRes, ridersRes, offersRes, surgeMultiplier] = await Promise.all([
        db.query<{ status: string; cnt: string }>(
          `SELECT status, COUNT(*)::text AS cnt FROM orders GROUP BY status`,
        ),
        db.query<{ online: string; busy: string; total: string }>(
          `SELECT
             COUNT(*) FILTER (WHERE is_online = TRUE)::text AS online,
             COUNT(*) FILTER (WHERE is_online = TRUE AND active_orders >= capacity)::text AS busy,
             COUNT(*)::text AS total
           FROM riders`,
        ),
        db.query<{ status: string; cnt: string }>(
          `SELECT status, COUNT(*)::text AS cnt FROM dispatch_offers GROUP BY status`,
        ),
        computeSurgeMultiplier(db),
      ]);

      const ordersByStatus: Record<string, number> = {};
      for (const row of ordersRes.rows) ordersByStatus[row.status] = Number(row.cnt);

      const offersByStatus: Record<string, number> = {};
      for (const row of offersRes.rows) offersByStatus[row.status] = Number(row.cnt);

      const riderStats = ridersRes.rows[0] ?? { online: "0", busy: "0", total: "0" };

      return {
        orders_by_status: ordersByStatus,
        riders: {
          total: Number(riderStats.total),
          online: Number(riderStats.online),
          at_capacity: Number(riderStats.busy),
        },
        offers_by_status: offersByStatus,
        surge_multiplier: surgeMultiplier,
        generated_at: new Date().toISOString(),
      };
    },
  );
}
