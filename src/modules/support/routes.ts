import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppEnv } from "../../config/env.js";
import type { Database } from "../../db/pool.js";
import type { LocationStore } from "../../location/store.js";
import { AppError } from "../auth/errors.js";
import { assertOrderAccess, createPermissionGuard } from "../auth/rbac.js";
import type { OrderRow } from "../orders/service.js";

const supportAskSchema = z.object({
  order_id: z.string().min(1),
  question: z.string().min(1).max(500),
});

export type DelayReason =
  | "ON_TIME"
  | "PAYMENT_PENDING"
  | "KITCHEN_PREP_DELAY"
  | "DISPATCH_NO_RIDER"
  | "DISPATCH_RETRYING"
  | "RIDER_TRANSIT_DELAY"
  | "DELIVERED"
  | "CANCELLED";

export interface ToolTrace {
  tool: string;
  args: Record<string, unknown>;
  result: Record<string, unknown>;
}

interface OrderEventRow {
  event_type: string;
  from_status: string | null;
  to_status: string | null;
  metadata: Record<string, unknown>;
  created_at: string | Date;
}

function minutesSince(ts: string | Date | null): number {
  if (!ts) return 0;
  const ms = ts instanceof Date ? ts.getTime() : Date.parse(ts);
  if (Number.isNaN(ms)) return 0;
  return Math.max(0, (Date.now() - ms) / 60_000);
}

/**
 * Deterministic delay classifier grounded strictly in database facts.
 */
export function classifyDelayReason(
  order: OrderRow,
  events: OrderEventRow[],
  offerStats: { expiredCount: number; pendingCount: number },
): { reason: DelayReason; explanation: string } {
  if (order.status === "DELIVERED") {
    return { reason: "DELIVERED", explanation: "Order has already been delivered." };
  }
  if (order.status === "CANCELLED") {
    return {
      reason: "CANCELLED",
      explanation: order.cancel_reason
        ? `Order was cancelled: ${order.cancel_reason}.`
        : "Order was cancelled.",
    };
  }
  if (order.status === "PLACED" && order.payment_status !== "SUCCEEDED") {
    return {
      reason: "PAYMENT_PENDING",
      explanation: `Order is in PLACED status awaiting payment confirmation (payment_status=${order.payment_status}).`,
    };
  }
  if (order.status === "ACCEPTED") {
    const prepMins = minutesSince(order.accepted_at);
    if (prepMins > 15) {
      return {
        reason: "KITCHEN_PREP_DELAY",
        explanation: `Order has been in ACCEPTED status for ${prepMins.toFixed(1)} minutes while the restaurant prepares it.`,
      };
    }
    return {
      reason: "ON_TIME",
      explanation: `Order was ACCEPTED ${prepMins.toFixed(1)} minutes ago and is being prepared.`,
    };
  }
  if (order.status === "READY" && !order.rider_id) {
    const hasNoRiderEvent = events.some((e) => e.event_type === "DISPATCH_NO_RIDER");
    if (offerStats.expiredCount > 0) {
      return {
        reason: "DISPATCH_RETRYING",
        explanation: `Order is READY and dispatch is retrying after ${offerStats.expiredCount} expired rider offer(s).`,
      };
    }
    if (hasNoRiderEvent || minutesSince(order.ready_at) > 2) {
      return {
        reason: "DISPATCH_NO_RIDER",
        explanation: "Order is READY, and dispatch is searching for an available rider within the delivery radius.",
      };
    }
    return {
      reason: "ON_TIME",
      explanation:
        offerStats.pendingCount > 0
          ? "Order is READY and has an active offer sent to the nearest rider."
          : "Order just became READY and is queued for dispatch.",
    };
  }
  if (order.status === "READY" && order.rider_id) {
    return {
      reason: "ON_TIME",
      explanation: `Order is READY and assigned to rider ${order.rider_id} for pickup.`,
    };
  }
  if (order.status === "PICKED_UP") {
    const transitMins = minutesSince(order.picked_up_at);
    if (transitMins > 25) {
      return {
        reason: "RIDER_TRANSIT_DELAY",
        explanation: `Order was PICKED_UP ${transitMins.toFixed(1)} minutes ago and transit is taking longer than usual.`,
      };
    }
    return {
      reason: "ON_TIME",
      explanation: `Rider ${order.rider_id ?? "assigned"} picked up the order ${transitMins.toFixed(1)} minutes ago and is en route.`,
    };
  }
  return {
    reason: "ON_TIME",
    explanation: `Order is currently in ${order.status} status.`,
  };
}

function buildGroundedAnswer(
  question: string,
  order: OrderRow,
  riderLoc: { lat: number; lng: number } | null,
  delay: { reason: DelayReason; explanation: string },
): string {
  const q = question.toLowerCase();
  const etaText =
    order.status === "DELIVERED" || order.status === "CANCELLED"
      ? ""
      : order.eta_seconds != null
        ? ` Estimated ETA: ~${Math.max(1, Math.round(Number(order.eta_seconds) / 60))} min (${order.eta_seconds}s).`
        : "";
  const locText = riderLoc
    ? ` Rider last seen at (${riderLoc.lat.toFixed(5)}, ${riderLoc.lng.toFixed(5)}).`
    : "";

  if (q.includes("late") || q.includes("delay") || q.includes("why") || q.includes("slow")) {
    return `Order ${order.id} is currently ${order.status}. Delay classification: ${delay.reason}. ${delay.explanation}${etaText}`;
  }

  return `Order ${order.id} is currently ${order.status} (payment: ${order.payment_status}, total: ${Number(order.total)}). ${delay.explanation}${locText}${etaText}`;
}

async function tryGeminiSynthesis(
  apiKey: string,
  model: string,
  question: string,
  toolTraces: ToolTrace[],
): Promise<string | null> {
  try {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
    const body = {
      contents: [
        {
          role: "user",
          parts: [
            {
              text: [
                "You are Tomato Live's order support assistant.",
                "Answer the customer's question strictly using ONLY the verified tool results below.",
                "NEVER invent an order status, rider name, ETA, or delay reason not present in the tool results.",
                "Keep the answer concise (1-3 sentences).",
                `Question: ${question}`,
                `Tool results: ${JSON.stringify(toolTraces)}`,
              ].join("\n"),
            },
          ],
        },
      ],
      generationConfig: { temperature: 0.1, maxOutputTokens: 200 },
    };

    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return null;
    const json = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text = json.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    return text || null;
  } catch {
    return null;
  }
}

export function registerSupportRoutes(
  app: FastifyInstance,
  deps: { db: Database; env: AppEnv; locationStore: LocationStore },
): void {
  const { db, env, locationStore } = deps;

  app.post(
    "/api/support/ask",
    {
      preHandler: createPermissionGuard(env.JWT_SECRET, ["support:ask:own", "support:ask:any"]),
      schema: {
        tags: ["AI Support"],
        summary: "Answer order status & delay questions strictly from live tool calls",
        body: {
          type: "object",
          required: ["order_id", "question"],
          properties: {
            order_id: { type: "string" },
            question: { type: "string" },
          },
        },
      },
    },
    async (request, reply) => {
      const parsed = supportAskSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError(400, "VALIDATION_ERROR", "Invalid support request", {
          issues: parsed.error.issues,
        });
      }

      const { order_id: orderId, question } = parsed.data;
      const toolTraces: ToolTrace[] = [];

      // Tool 1: get_order_snapshot
      const orderRes = await db.query<OrderRow>(`SELECT * FROM orders WHERE id = $1`, [orderId]);
      if (orderRes.rows.length === 0) {
        throw new AppError(404, "ORDER_NOT_FOUND", `Order '${orderId}' not found`);
      }
      const order = orderRes.rows[0]!;
      assertOrderAccess(request.authUser!, order, "support");
      toolTraces.push({
        tool: "get_order_snapshot",
        args: { order_id: orderId },
        result: {
          id: order.id,
          status: order.status,
          payment_status: order.payment_status,
          rider_id: order.rider_id,
          total: Number(order.total),
          eta_seconds: order.eta_seconds != null ? Number(order.eta_seconds) : null,
        },
      });

      // Tool 2: get_order_events
      const eventsRes = await db.query<OrderEventRow>(
        `SELECT event_type, from_status, to_status, metadata, created_at
         FROM order_events WHERE order_id = $1 ORDER BY id ASC`,
        [orderId],
      );
      toolTraces.push({
        tool: "get_order_events",
        args: { order_id: orderId },
        result: {
          count: eventsRes.rows.length,
          events: eventsRes.rows.map((e) => ({
            event_type: e.event_type,
            from_status: e.from_status,
            to_status: e.to_status,
            created_at: e.created_at,
          })),
        },
      });

      // Tool 3: get_rider_location_and_eta
      const riderLoc = order.rider_id
        ? await locationStore.getLocation(order.rider_id)
        : null;
      toolTraces.push({
        tool: "get_rider_location_and_eta",
        args: { order_id: orderId, rider_id: order.rider_id },
        result: {
          rider_id: order.rider_id,
          rider_location: riderLoc ? { lat: riderLoc.lat, lng: riderLoc.lng } : null,
          eta_seconds: order.eta_seconds != null ? Number(order.eta_seconds) : null,
        },
      });

      // Tool 4: classify_delay_reason
      const offerStatsRes = await db.query<{
        expired_count: string;
        pending_count: string;
      }>(
        `SELECT
           COUNT(*) FILTER (WHERE status = 'EXPIRED')::text AS expired_count,
           COUNT(*) FILTER (WHERE status = 'PENDING' AND expires_at > NOW())::text AS pending_count
         FROM dispatch_offers WHERE order_id = $1`,
        [orderId],
      );
      const offerStats = {
        expiredCount: Number(offerStatsRes.rows[0]?.expired_count ?? 0),
        pendingCount: Number(offerStatsRes.rows[0]?.pending_count ?? 0),
      };
      const delay = classifyDelayReason(order, eventsRes.rows, offerStats);
      toolTraces.push({
        tool: "classify_delay_reason",
        args: { order_id: orderId },
        result: {
          delay_reason: delay.reason,
          explanation: delay.explanation,
          expired_offers: offerStats.expiredCount,
          pending_offers: offerStats.pendingCount,
        },
      });

      let answer: string | null = null;
      let provider: "gemini" | "grounded_deterministic" = "grounded_deterministic";
      if (env.GEMINI_API_KEY) {
        answer = await tryGeminiSynthesis(env.GEMINI_API_KEY, env.GEMINI_MODEL, question, toolTraces);
        if (answer) provider = "gemini";
      }
      if (!answer) {
        answer = buildGroundedAnswer(question, order, riderLoc, delay);
      }

      return reply.send({
        order_id: order.id,
        status: order.status,
        delay_reason: delay.reason,
        explanation: delay.explanation,
        answer,
        grounded: true,
        provider,
        tool_calls: toolTraces,
      });
    },
  );
}
