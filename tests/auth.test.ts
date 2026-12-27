import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp, type AppContext } from "../src/app.js";

describe("Auth Sign Up & Sign In", () => {
  let ctx: AppContext;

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
  });

  afterAll(async () => {
    await ctx?.close();
  });

  it("signs up a customer, hashes password, rejects duplicates, and signs in", async () => {
    const signup = await ctx.app.inject({
      method: "POST",
      url: "/api/auth/signup",
      payload: {
        name: "Aarav Test",
        email: "aarav@example.com",
        password: "strongpassword123",
        role: "customer",
      },
    });
    expect(signup.statusCode).toBe(201);
    const body = signup.json();
    expect(body.token).toBeTruthy();
    expect(body.user.email).toBe("aarav@example.com");
    expect(body.user.role).toBe("customer");
    expect(body.user.password_hash).toBeUndefined();
    expect(body.user.permissions).toContain("order:create");

    // Duplicate email rejected.
    const dup = await ctx.app.inject({
      method: "POST",
      url: "/api/auth/signup",
      payload: {
        name: "Aarav Duplicate",
        email: "AARAV@example.com",
        password: "anotherpassword",
        role: "customer",
      },
    });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error.code).toBe("EMAIL_ALREADY_EXISTS");

    // Wrong password rejected.
    const badSignin = await ctx.app.inject({
      method: "POST",
      url: "/api/auth/signin",
      payload: {
        email: "aarav@example.com",
        password: "wrongpassword",
      },
    });
    expect(badSignin.statusCode).toBe(401);
    expect(badSignin.json().error.code).toBe("INVALID_CREDENTIALS");

    // Correct signin succeeds and token works on /api/auth/me.
    const signin = await ctx.app.inject({
      method: "POST",
      url: "/api/auth/signin",
      payload: {
        email: "aarav@example.com",
        password: "strongpassword123",
      },
    });
    expect(signin.statusCode).toBe(200);
    const signinToken = signin.json().token as string;

    const me = await ctx.app.inject({
      method: "GET",
      url: "/api/auth/me",
      headers: { authorization: `Bearer ${signinToken}` },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json().id).toBe(body.user.id);
  });

  it("blocks self-registration as admin", async () => {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/auth/signup",
      payload: {
        name: "Sneaky Admin",
        email: "sneaky@example.com",
        password: "strongpassword123",
        role: "admin",
      },
    });
    expect([400, 403]).toContain(res.statusCode);
    expect(res.json().error).toBeDefined();
  });

  it("signs up a rider and registers them in the live location store", async () => {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/api/auth/signup",
      payload: {
        name: "Priya Rider",
        email: "priya@example.com",
        password: "strongpassword123",
        role: "rider",
        capacity: 3,
        lat: 12.9716,
        lng: 77.5946,
      },
    });
    expect(res.statusCode).toBe(201);
    const riderId = res.json().user.id as string;
    const loc = await ctx.locationStore.getLocation(riderId);
    expect(loc).not.toBeNull();
    expect(loc!.lat).toBeCloseTo(12.9716, 3);
  });

  it("serves the Sign In / Sign Up HTML page at /auth, /signin, and /signup", async () => {
    for (const url of ["/auth", "/signin", "/signup"]) {
      const res = await ctx.app.inject({ method: "GET", url });
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toContain("text/html");
      expect(res.body).toContain("Tomato Live");
    }
  });
});
