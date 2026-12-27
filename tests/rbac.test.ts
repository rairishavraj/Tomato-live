import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp, type AppContext } from "../src/app.js";
import { signToken } from "../src/modules/auth/jwt.js";

describe("RBAC & Object-Level Authorization", () => {
  let ctx: AppContext;
  let adminToken: string;

  beforeAll(async () => {
    ctx = await buildApp({
      NODE_ENV: "test",
      ENABLE_EVAL_HOOKS: true,
      PAYMENT_WEBHOOK_SECRET: "whsec_aiopen_r2_test",
      PGLITE_DATA_DIR: "memory://",
      DATABASE_URL: "",
      REDIS_URL: "",
      RATE_LIMIT_MAX: 10000,
    });
    adminToken = signToken({ id: "admin_1", role: "admin", name: "Admin" }, ctx.env.JWT_SECRET);
  });

  afterAll(async () => {
    await ctx?.close();
  });

  async function seed() {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/eval/actors",
      payload: {
        riders: 2,
        restaurants: 2,
        customers: 2,
        near: { lat: 12.9716, lng: 77.5946 },
        rider_capacity: 2,
      },
    });
    expect(res.statusCode).toBe(201);
    return res.json() as {
      riders: Array<{ id: string; token: string; capacity: number }>;
      restaurants: Array<{ id: string; token: string }>;
      customers: Array<{ id: string; token: string }>;
    };
  }

  it("returns resolved permissions on GET /api/auth/me", async () => {
    const { customers, riders, restaurants } = await seed();

    const custMe = await ctx.app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${customers[0]!.token}` },
    });
    expect(custMe.statusCode).toBe(200);
    expect(custMe.json().role).toBe("customer");
    expect(custMe.json().permissions).toContain("order:create");
    expect(custMe.json().permissions).not.toContain("admin:rbac:read");

    const riderMe = await ctx.app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${riders[0]!.token}` },
    });
    expect(riderMe.json().permissions).toContain("rider:offers:accept:own");
    expect(riderMe.json().permissions).not.toContain("order:create");

    const restMe = await ctx.app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${restaurants[0]!.token}` },
    });
    expect(restMe.json().permissions).toContain("order:status:ready");

    const adminMe = await ctx.app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(adminMe.json().permissions).toContain("admin:overview:read");
    expect(adminMe.json().permissions).toContain("admin:rbac:read");
  });

  it("enforces strict ownership on order read, support ask, and rider resources", async () => {
    const { customers, restaurants, riders } = await seed();
    const [cust1, cust2] = customers;
    const [rest1, rest2] = restaurants;
    const [rider1, rider2] = riders;

    // Customer 1 places an order at Restaurant 1.
    const orderRes = await ctx.app.inject({
      method: "POST",
      url: "/api/orders",
      headers: {
        authorization: `Bearer ${cust1!.token}`,
        "idempotency-key": "rbac-ord-1",
      },
      payload: {
        restaurant_id: rest1!.id,
        items: [{ name: "Paneer Roll", qty: 1, price: 150 }],
        dropoff: { lat: 12.975, lng: 77.598 },
      },
    });
    expect(orderRes.statusCode).toBe(201);
    const orderId = orderRes.json().id as string;

    // Owner customer, owner restaurant, and admin CAN read.
    for (const tok of [cust1!.token, rest1!.token, adminToken]) {
      const ok = await ctx.app.inject({
        method: "GET",
        url: `/api/orders/${orderId}`,
        headers: { authorization: `Bearer ${tok}` },
      });
      expect(ok.statusCode).toBe(200);
    }

    // Other customer, other restaurant, and unassigned rider CANNOT read.
    for (const tok of [cust2!.token, rest2!.token, rider1!.token]) {
      const denied = await ctx.app.inject({
        method: "GET",
        url: `/api/orders/${orderId}`,
        headers: { authorization: `Bearer ${tok}` },
      });
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error.code).toBe("FORBIDDEN");
    }

    // Other customer cannot call AI support on Customer 1's order.
    const supportDenied = await ctx.app.inject({
      method: "POST",
      url: "/api/support/ask",
      headers: { authorization: `Bearer ${cust2!.token}` },
      payload: { order_id: orderId, question: "Where is my order?" },
    });
    expect(supportDenied.statusCode).toBe(403);

    // Rider cannot call AI support (no support permission).
    const riderSupportDenied = await ctx.app.inject({
      method: "POST",
      url: "/api/support/ask",
      headers: { authorization: `Bearer ${rider1!.token}` },
      payload: { order_id: orderId, question: "Where is my order?" },
    });
    expect(riderSupportDenied.statusCode).toBe(403);

    // Rider 1 cannot update Rider 2's location or view Rider 2's offers.
    const locDenied = await ctx.app.inject({
      method: "POST",
      url: `/api/riders/${rider2!.id}/location`,
      headers: { authorization: `Bearer ${rider1!.token}` },
      payload: { lat: 12.972, lng: 77.595 },
    });
    expect(locDenied.statusCode).toBe(403);

    const offersDenied = await ctx.app.inject({
      method: "GET",
      url: `/api/riders/${rider2!.id}/offers`,
      headers: { authorization: `Bearer ${rider1!.token}` },
    });
    expect(offersDenied.statusCode).toBe(403);

    // Admin CAN view any rider's offers.
    const adminOffersOk = await ctx.app.inject({
      method: "GET",
      url: `/api/riders/${rider2!.id}/offers`,
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(adminOffersOk.statusCode).toBe(200);
  });

  it("restricts admin RBAC matrix and ops overview strictly to admin role", async () => {
    const { customers, restaurants, riders } = await seed();

    for (const tok of [customers[0]!.token, restaurants[0]!.token, riders[0]!.token]) {
      const matrixDenied = await ctx.app.inject({
        method: "GET",
        url: "/api/admin/rbac/matrix",
        headers: { authorization: `Bearer ${tok}` },
      });
      expect(matrixDenied.statusCode).toBe(403);

      const overviewDenied = await ctx.app.inject({
        method: "GET",
        url: "/api/admin/overview",
        headers: { authorization: `Bearer ${tok}` },
      });
      expect(overviewDenied.statusCode).toBe(403);
    }

    const matrixOk = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/rbac/matrix",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(matrixOk.statusCode).toBe(200);
    expect(matrixOk.json().roles).toEqual(["customer", "restaurant", "rider", "admin"]);

    const overviewOk = await ctx.app.inject({
      method: "GET",
      url: "/api/admin/overview",
      headers: { authorization: `Bearer ${adminToken}` },
    });
    expect(overviewOk.statusCode).toBe(200);
    expect(overviewOk.json().riders).toBeDefined();
    expect(typeof overviewOk.json().surge_multiplier).toBe("number");
  });
});
