import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp, type AppContext } from "../src/app.js";
import { signWebhookPayload } from "../src/modules/payments/webhook.js";

const WEBHOOK_SECRET = "whsec_aiopen_r2_test";

async function seedActors(
  ctx: AppContext,
  opts: { riders: number; restaurants: number; customers: number; riderCapacity?: number },
) {
  const res = await ctx.app.inject({
    method: "POST",
    url: "/api/eval/actors",
    payload: {
      riders: opts.riders,
      restaurants: opts.restaurants,
      customers: opts.customers,
      near: { lat: 12.9716, lng: 77.5946 },
      rider_capacity: opts.riderCapacity ?? 2,
    },
  });
  expect(res.statusCode).toBe(201);
  return res.json() as {
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  };
}

async function createPaidOrder(
  ctx: AppContext,
  customerToken: string,
  restaurantId: string,
  idemKey: string,
  dropoff = { lat: 12.975, lng: 77.598 },
) {
  const orderRes = await ctx.app.inject({
    method: "POST",
    url: "/api/orders",
    headers: {
      authorization: `Bearer ${customerToken}`,
      "idempotency-key": idemKey,
    },
    payload: {
      restaurant_id: restaurantId,
      items: [{ name: "Masala Dosa", qty: 1, price: 180 }],
      dropoff,
    },
  });
  expect(orderRes.statusCode).toBe(201);
  const order = orderRes.json() as { id: string; status: string; total: number };

  const rawBody = JSON.stringify({
    id: `evt_${idemKey}`,
    type: "payment.succeeded",
    data: { order_id: order.id, amount: order.total },
  });
  const sig = signWebhookPayload(WEBHOOK_SECRET, rawBody);
  const whRes = await ctx.app.inject({
    method: "POST",
    url: "/api/payments/webhook",
    headers: {
      "content-type": "application/json",
      "x-signature": sig,
    },
    payload: rawBody,
  });
  expect(whRes.statusCode).toBe(200);
  return order;
}

describe("Tomato Live Integration Suite", () => {
  let ctx: AppContext;

  beforeAll(async () => {
    ctx = await buildApp({
      NODE_ENV: "test",
      ENABLE_EVAL_HOOKS: true,
      PAYMENT_WEBHOOK_SECRET: WEBHOOK_SECRET,
      PAYMENT_WEBHOOK_TOLERANCE_SECONDS: 300,
      OFFER_TIMEOUT_SECONDS: 30,
      RIDER_OFFLINE_SECONDS: 60,
      RATE_LIMIT_MAX: 10000,
      PGLITE_DATA_DIR: "memory://",
      DATABASE_URL: "",
      REDIS_URL: "",
    });
  });

  afterAll(async () => {
    await ctx?.close();
  });

  it("M1: serves OpenAPI docs, health check, and rejects unauthenticated requests", async () => {
    const health = await ctx.app.inject({ method: "GET", url: "/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json().status).toBe("ok");

    const docsJson = await ctx.app.inject({ method: "GET", url: "/docs/json" });
    expect(docsJson.statusCode).toBe(200);
    expect(docsJson.json().openapi).toBeDefined();

    const unauth = await ctx.app.inject({ method: "GET", url: "/api/orders/ord_missing" });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.json().error.code).toBe("UNAUTHORIZED");
  });

  it("M2: enforces idempotent order creation and rejects illegal state transitions", async () => {
    const { restaurants, customers } = await seedActors(ctx, {
      riders: 1,
      restaurants: 1,
      customers: 1,
    });
    const cust = customers[0]!;
    const rest = restaurants[0]!;

    const first = await ctx.app.inject({
      method: "POST",
      url: "/api/orders",
      headers: {
        authorization: `Bearer ${cust.token}`,
        "idempotency-key": "idem-dup-1",
      },
      payload: {
        restaurant_id: rest.id,
        items: [{ name: "Idli", qty: 2, price: 60 }],
        dropoff: { lat: 12.976, lng: 77.599 },
      },
    });
    expect(first.statusCode).toBe(201);
    const firstOrder = first.json();
    expect(firstOrder.id).toBeTruthy();
    expect(firstOrder.status).toBe("PLACED");
    expect(firstOrder.total).toBe(120);

    // Replay returns the exact same order without duplicating.
    const replay = await ctx.app.inject({
      method: "POST",
      url: "/api/orders",
      headers: {
        authorization: `Bearer ${cust.token}`,
        "idempotency-key": "idem-dup-1",
      },
      payload: {
        restaurant_id: rest.id,
        items: [{ name: "Idli", qty: 2, price: 60 }],
        dropoff: { lat: 12.976, lng: 77.599 },
      },
    });
    expect(replay.statusCode).toBe(200);
    expect(replay.json().id).toBe(firstOrder.id);

    // Same key with different payload is rejected.
    const conflict = await ctx.app.inject({
      method: "POST",
      url: "/api/orders",
      headers: {
        authorization: `Bearer ${cust.token}`,
        "idempotency-key": "idem-dup-1",
      },
      payload: {
        restaurant_id: rest.id,
        items: [{ name: "Biryani", qty: 1, price: 300 }],
        dropoff: { lat: 12.976, lng: 77.599 },
      },
    });
    expect(conflict.statusCode).toBe(409);
    expect(conflict.json().error.code).toBe("IDEMPOTENCY_KEY_CONFLICT");

    // Illegal jump PLACED -> READY is rejected.
    const illegalJump = await ctx.app.inject({
      method: "POST",
      url: `/api/orders/${firstOrder.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: "READY" },
    });
    expect(illegalJump.statusCode).toBe(409);
    expect(illegalJump.json().error.code).toBe("INVALID_TRANSITION");

    // Accepting before payment succeeds is rejected.
    const unpaidAccept = await ctx.app.inject({
      method: "POST",
      url: `/api/orders/${firstOrder.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: "ACCEPTED" },
    });
    expect(unpaidAccept.statusCode).toBe(409);
    expect(unpaidAccept.json().error.code).toBe("PAYMENT_REQUIRED");
  });

  it("M6: verifies HMAC payment webhook, rejects forged/replayed signatures, and deduplicates events", async () => {
    const { restaurants, customers } = await seedActors(ctx, {
      riders: 0,
      restaurants: 1,
      customers: 1,
    });
    const orderRes = await ctx.app.inject({
      method: "POST",
      url: "/api/orders",
      headers: {
        authorization: `Bearer ${customers[0]!.token}`,
        "idempotency-key": "idem-wh-1",
      },
      payload: {
        restaurant_id: restaurants[0]!.id,
        items: [{ name: "Vada", qty: 1, price: 50 }],
        dropoff: { lat: 12.974, lng: 77.597 },
      },
    });
    const order = orderRes.json();

    const body = JSON.stringify({
      id: "evt_wh_test_1",
      type: "payment.succeeded",
      data: { order_id: order.id, amount: order.total },
    });

    // Forged signature rejected.
    const forged = await ctx.app.inject({
      method: "POST",
      url: "/api/payments/webhook",
      headers: {
        "content-type": "application/json",
        "x-signature": signWebhookPayload("wrong_secret", body),
      },
      payload: body,
    });
    expect(forged.statusCode).toBe(401);
    expect(forged.json().error.code).toBe("INVALID_SIGNATURE");

    // Stale timestamp (replay attack) rejected.
    const staleTs = Math.floor(Date.now() / 1000) - 600;
    const stale = await ctx.app.inject({
      method: "POST",
      url: "/api/payments/webhook",
      headers: {
        "content-type": "application/json",
        "x-signature": signWebhookPayload(WEBHOOK_SECRET, body, staleTs),
      },
      payload: body,
    });
    expect(stale.statusCode).toBe(401);
    expect(stale.json().error.code).toBe("WEBHOOK_TIMESTAMP_EXPIRED");

    // Valid webhook succeeds.
    const validSig = signWebhookPayload(WEBHOOK_SECRET, body);
    const ok = await ctx.app.inject({
      method: "POST",
      url: "/api/payments/webhook",
      headers: {
        "content-type": "application/json",
        "x-signature": validSig,
      },
      payload: body,
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().duplicate).toBe(false);

    // Duplicate delivery is idempotently ignored.
    const dup = await ctx.app.inject({
      method: "POST",
      url: "/api/payments/webhook",
      headers: {
        "content-type": "application/json",
        "x-signature": validSig,
      },
      payload: body,
    });
    expect(dup.statusCode).toBe(200);
    expect(dup.json().duplicate).toBe(true);

    // Now restaurant can ACCEPTED -> order succeeds.
    const accept = await ctx.app.inject({
      method: "POST",
      url: `/api/orders/${order.id}/status`,
      headers: { authorization: `Bearer ${restaurants[0]!.token}` },
      payload: { status: "ACCEPTED" },
    });
    expect(accept.statusCode).toBe(200);
    expect(accept.json().status).toBe("ACCEPTED");
  });

  it("M3: stores rider pings and marks silent riders (>60s) offline", async () => {
    const { riders } = await seedActors(ctx, { riders: 1, restaurants: 0, customers: 0 });
    const rider = riders[0]!;

    const ping = await ctx.app.inject({
      method: "POST",
      url: `/api/riders/${rider.id}/location`,
      headers: { authorization: `Bearer ${rider.token}` },
      payload: { lat: 12.9716, lng: 77.5946 },
    });
    expect(ping.statusCode).toBe(200);

    // Simulate 65 seconds elapsing without a ping.
    const staleIds = await ctx.offlineSweeper.sweepOnce(Date.now() + 65_000);
    expect(staleIds).toContain(rider.id);

    const dbRow = await ctx.db.query<{ is_online: boolean }>(
      `SELECT is_online FROM riders WHERE id = $1`,
      [rider.id],
    );
    expect(dbRow.rows[0]?.is_online).toBe(false);
  });

  it("M4 & G1: prevents double assignment under parallel accept and enforces capacity & expiry", async () => {
    const { riders, restaurants, customers } = await seedActors(ctx, {
      riders: 2,
      restaurants: 1,
      customers: 1,
      riderCapacity: 1,
    });
    const rest = restaurants[0]!;
    const cust = customers[0]!;
    const r1 = riders[0]!;
    const r2 = riders[1]!;

    const order1 = await createPaidOrder(ctx, cust.token, rest.id, "idem-race-1");

    await ctx.app.inject({
      method: "POST",
      url: `/api/orders/${order1.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: "ACCEPTED" },
    });
    await ctx.app.inject({
      method: "POST",
      url: `/api/orders/${order1.id}/status`,
      headers: { authorization: `Bearer ${rest.token}` },
      payload: { status: "READY" },
    });

    await ctx.dispatchWorker.tick();

    // Find which rider received the offer.
    const offers1 = (
      await ctx.app.inject({
        method: "GET",
        url: `/api/riders/${r1.id}/offers`,
        headers: { authorization: `Bearer ${r1.token}` },
      })
    ).json().offers as Array<{ offer_id: string; order_id: string }>;
    const offers2 = (
      await ctx.app.inject({
        method: "GET",
        url: `/api/riders/${r2.id}/offers`,
        headers: { authorization: `Bearer ${r2.token}` },
      })
    ).json().offers as Array<{ offer_id: string; order_id: string }>;

    const targetRider = offers1.length > 0 ? r1 : r2;
    const otherRider = offers1.length > 0 ? r2 : r1;
    const winnerOffer = offers1.length > 0 ? offers1[0]! : offers2[0]!;
    expect(winnerOffer).toBeDefined();

    // Simulate a race by inserting a second pending offer for the other rider on the same order.
    const raceOfferId = "off_race_competing";
    await ctx.db.query(
      `INSERT INTO dispatch_offers (id, order_id, rider_id, status, attempt, expires_at)
       VALUES ($1, $2, $3, 'PENDING', 1, NOW() + INTERVAL '30 seconds')`,
      [raceOfferId, order1.id, otherRider.id],
    );

    const [accA, accB] = await Promise.all([
      ctx.app.inject({
        method: "POST",
        url: `/api/riders/${targetRider.id}/offers/${winnerOffer.offer_id}/accept`,
        headers: { authorization: `Bearer ${targetRider.token}` },
      }),
      ctx.app.inject({
        method: "POST",
        url: `/api/riders/${otherRider.id}/offers/${raceOfferId}/accept`,
        headers: { authorization: `Bearer ${otherRider.token}` },
      }),
    ]);

    const statuses = [accA.statusCode, accB.statusCode].sort();
    expect(statuses).toEqual([200, 409]);

    const finalAccepted = await ctx.db.query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM dispatch_offers WHERE order_id = $1 AND status = 'ACCEPTED'`,
      [order1.id],
    );
    expect(Number(finalAccepted.rows[0]?.cnt)).toBe(1);

    // Late accept after timeout must fail with OFFER_EXPIRED.
    const order2 = await createPaidOrder(ctx, cust.token, rest.id, "idem-exp-1");
    await ctx.db.query(
      `UPDATE orders SET status = 'READY', ready_at = NOW() WHERE id = $1`,
      [order2.id],
    );
    await ctx.db.query(
      `INSERT INTO dispatch_offers (id, order_id, rider_id, status, attempt, expires_at)
       VALUES ('off_expired_test', $1, $2, 'PENDING', 1, NOW() - INTERVAL '5 seconds')`,
      [order2.id, otherRider.id],
    );

    const lateRes = await ctx.app.inject({
      method: "POST",
      url: `/api/riders/${otherRider.id}/offers/off_expired_test/accept`,
      headers: { authorization: `Bearer ${otherRider.token}` },
    });
    expect(lateRes.statusCode).toBe(409);
    expect(lateRes.json().error.code).toBe("OFFER_EXPIRED");
  });

  it("M7: answers AI support questions strictly grounded in live order tool calls", async () => {
    const { restaurants, customers } = await seedActors(ctx, {
      riders: 0,
      restaurants: 1,
      customers: 1,
    });
    const cust = customers[0]!;
    const rest = restaurants[0]!;

    const orderRes = await ctx.app.inject({
      method: "POST",
      url: "/api/orders",
      headers: {
        authorization: `Bearer ${cust.token}`,
        "idempotency-key": "idem-support-1",
      },
      payload: {
        restaurant_id: rest.id,
        items: [{ name: "Filter Coffee", qty: 1, price: 40 }],
        dropoff: { lat: 12.976, lng: 77.599 },
      },
    });
    const order = orderRes.json();

    const askRes = await ctx.app.inject({
      method: "POST",
      url: "/api/support/ask",
      headers: { authorization: `Bearer ${cust.token}` },
      payload: { order_id: order.id, question: "Why is my order late?" },
    });
    expect(askRes.statusCode).toBe(200);
    const body = askRes.json();
    expect(body.grounded).toBe(true);
    expect(body.status).toBe("PLACED");
    expect(body.delay_reason).toBe("PAYMENT_PENDING");
    expect(body.tool_calls.length).toBe(4);
    expect(body.answer).toContain("PLACED");
  });
});
