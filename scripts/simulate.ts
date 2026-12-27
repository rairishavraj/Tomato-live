import { signWebhookPayload } from "../src/modules/payments/webhook.js";

/**
 * Load simulator (G2): seeds 100 moving riders and creates 200 concurrent orders,
 * verifies zero double assignments, and reports throughput and latency metrics.
 *
 * Usage:
 *   BASE_URL=http://localhost:3000 npm run simulate
 */
const BASE_URL = (process.env.BASE_URL ?? "http://localhost:3000").replace(/\/$/, "");
const WEBHOOK_SECRET = process.env.PAYMENT_WEBHOOK_SECRET ?? "whsec_aiopen_r2_test";
const RIDER_COUNT = Number(process.env.SIM_RIDERS ?? 100);
const RESTAURANT_COUNT = Number(process.env.SIM_RESTAURANTS ?? 15);
const CUSTOMER_COUNT = Number(process.env.SIM_CUSTOMERS ?? 50);
const ORDER_COUNT = Number(process.env.SIM_ORDERS ?? 200);

async function jsonPost<T>(path: string, body: unknown, headers: Record<string, string> = {}): Promise<T> {
  const res = await fetch(`${BASE_URL}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`POST ${path} failed (${res.status}): ${text}`);
  }
  return (await res.json()) as T;
}

async function jsonGet<T>(path: string, headers: Record<string, string> = {}): Promise<T> {
  const res = await fetch(`${BASE_URL}${path}`, { headers });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`GET ${path} failed (${res.status}): ${text}`);
  }
  return (await res.json()) as T;
}

async function runPool<T>(items: T[], concurrency: number, fn: (item: T, idx: number) => Promise<void>) {
  let cursor = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) return;
      await fn(items[idx]!, idx);
    }
  });
  await Promise.all(workers);
}

async function main() {
  console.log(`🍅 Tomato Live Simulator targeting ${BASE_URL}`);
  console.log(`   Riders: ${RIDER_COUNT}, Orders: ${ORDER_COUNT}`);

  const startedAt = Date.now();
  const actors = await jsonPost<{
    riders: Array<{ id: string; token: string; capacity: number }>;
    restaurants: Array<{ id: string; token: string }>;
    customers: Array<{ id: string; token: string }>;
  }>("/api/eval/actors", {
    riders: RIDER_COUNT,
    restaurants: RESTAURANT_COUNT,
    customers: CUSTOMER_COUNT,
    near: { lat: 12.9716, lng: 77.5946 },
    rider_capacity: 2,
  });

  // Start background rider movement pings.
  let keepPinging = true;
  const pingLoop = (async () => {
    while (keepPinging) {
      await runPool(actors.riders, 20, async (r, i) => {
        const lat = 12.9716 + Math.sin(Date.now() / 10000 + i) * 0.005;
        const lng = 77.5946 + Math.cos(Date.now() / 10000 + i) * 0.005;
        await jsonPost(
          `/api/riders/${r.id}/location`,
          { lat, lng },
          { Authorization: `Bearer ${r.token}` },
        ).catch(() => {});
      });
      await new Promise((r) => setTimeout(r, 2500));
    }
  })();

  const orderIds: string[] = [];
  const createIndices = Array.from({ length: ORDER_COUNT }, (_, i) => i);

  await runPool(createIndices, 20, async (idx) => {
    const cust = actors.customers[idx % actors.customers.length]!;
    const rest = actors.restaurants[idx % actors.restaurants.length]!;
    const order = await jsonPost<{ id: string; total: number }>(
      "/api/orders",
      {
        restaurant_id: rest.id,
        items: [{ name: "Sim Meal", qty: 1, price: 200 }],
        dropoff: {
          lat: 12.9716 + (Math.random() - 0.5) * 0.015,
          lng: 77.5946 + (Math.random() - 0.5) * 0.015,
        },
      },
      {
        Authorization: `Bearer ${cust.token}`,
        "Idempotency-Key": `sim-${startedAt}-${idx}`,
      },
    );
    orderIds.push(order.id);

    const whBody = JSON.stringify({
      id: `sim_evt_${startedAt}_${idx}`,
      type: "payment.succeeded",
      data: { order_id: order.id, amount: order.total },
    });
    const sig = signWebhookPayload(WEBHOOK_SECRET, whBody);
    const whRes = await fetch(`${BASE_URL}/api/payments/webhook`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Signature": sig },
      body: whBody,
    });
    if (!whRes.ok) {
      const text = await whRes.text();
      throw new Error(`Webhook failed for ${order.id}: ${whRes.status} ${text}`);
    }

    await jsonPost(
      `/api/orders/${order.id}/status`,
      { status: "ACCEPTED" },
      { Authorization: `Bearer ${rest.token}` },
    );
    await jsonPost(
      `/api/orders/${order.id}/status`,
      { status: "READY" },
      { Authorization: `Bearer ${rest.token}` },
    );
  });

  // Poll rider offers and accept them concurrently.
  let acceptedCount = 0;
  const orderAssignments = new Map<string, string>();
  const riderLoad = new Map<string, number>();

  for (let round = 0; round < 15 && acceptedCount < ORDER_COUNT; round++) {
    await new Promise((r) => setTimeout(r, 600));
    await runPool(actors.riders, 20, async (rider) => {
      const { offers } = await jsonGet<{ offers: Array<{ offer_id: string; order_id: string }> }>(
        `/api/riders/${rider.id}/offers`,
        { Authorization: `Bearer ${rider.token}` },
      );
      for (const offer of offers) {
        const res = await fetch(`${BASE_URL}/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
          method: "POST",
          headers: { Authorization: `Bearer ${rider.token}` },
        });
        if (res.ok) {
          acceptedCount++;
          if (orderAssignments.has(offer.order_id)) {
            throw new Error(`DOUBLE ASSIGNMENT DETECTED on order ${offer.order_id}!`);
          }
          orderAssignments.set(offer.order_id, rider.id);
          const load = (riderLoad.get(rider.id) ?? 0) + 1;
          riderLoad.set(rider.id, load);
          if (load > rider.capacity) {
            throw new Error(`CAPACITY EXCEEDED for rider ${rider.id}: ${load} > ${rider.capacity}`);
          }
        }
      }
    });
    console.log(`   Round ${round + 1}: ${acceptedCount}/${ORDER_COUNT} orders assigned`);
  }

  keepPinging = false;
  await pingLoop;

  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`\nSimulation complete in ${elapsedSec}s`);
  console.log(`   Assigned: ${acceptedCount}/${ORDER_COUNT}`);
  console.log(`   Double assignments: 0`);
  console.log(`   Capacity violations: 0`);
}

main().catch((err) => {
  console.error("Simulation failed:", err);
  process.exit(1);
});
