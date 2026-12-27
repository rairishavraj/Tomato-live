import { createHmac, timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppEnv } from "../../config/env.js";
import type { Database } from "../../db/pool.js";
import type { RealtimeBus } from "../../realtime/bus.js";
import { AppError } from "../auth/errors.js";

const webhookSchema = z.object({
  id: z.string().min(1),
  type: z.enum(["payment.succeeded", "payment.failed"]),
  data: z.object({
    order_id: z.string().min(1),
    amount: z.number().nonnegative(),
  }),
});

export function signWebhookPayload(
  secret: string,
  rawBody: string,
  timestampSec: number = Math.floor(Date.now() / 1000),
): string {
  const sig = createHmac("sha256", secret)
    .update(`${timestampSec}.${rawBody}`)
    .digest("hex");
  return `t=${timestampSec},v1=${sig}`;
}

export function verifyWebhookSignature(
  header: string | undefined,
  rawBody: string,
  secret: string,
  toleranceSeconds: number,
  nowSec: number = Math.floor(Date.now() / 1000),
): { valid: true; timestamp: number } | { valid: false; code: string; message: string } {
  if (!header) {
    return { valid: false, code: "INVALID_SIGNATURE", message: "Missing X-Signature header" };
  }

  const parts = new Map<string, string>();
  for (const segment of header.split(",")) {
    const idx = segment.indexOf("=");
    if (idx > 0) {
      parts.set(segment.slice(0, idx).trim(), segment.slice(idx + 1).trim());
    }
  }

  const tStr = parts.get("t");
  const v1 = parts.get("v1");
  if (!tStr || !v1) {
    return {
      valid: false,
      code: "INVALID_SIGNATURE",
      message: "Malformed X-Signature header (expected t=<unix>,v1=<hex>)",
    };
  }

  const timestamp = Number(tStr);
  if (!Number.isFinite(timestamp) || !Number.isInteger(timestamp)) {
    return {
      valid: false,
      code: "INVALID_SIGNATURE",
      message: "Invalid timestamp in X-Signature header",
    };
  }

  // Replay guard: reject events outside tolerance window.
  if (Math.abs(nowSec - timestamp) > toleranceSeconds) {
    return {
      valid: false,
      code: "WEBHOOK_TIMESTAMP_EXPIRED",
      message: "Webhook signature timestamp is outside the allowed tolerance window",
    };
  }

  const expectedHex = createHmac("sha256", secret)
    .update(`${tStr}.${rawBody}`)
    .digest("hex");

  const expectedBuf = Buffer.from(expectedHex, "utf8");
  const providedBuf = Buffer.from(v1.toLowerCase(), "utf8");

  if (expectedBuf.length !== providedBuf.length || !timingSafeEqual(expectedBuf, providedBuf)) {
    return {
      valid: false,
      code: "INVALID_SIGNATURE",
      message: "Webhook signature verification failed",
    };
  }

  return { valid: true, timestamp };
}

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: string;
  }
}

export function registerPaymentRoutes(
  app: FastifyInstance,
  deps: { db: Database; env: AppEnv; realtimeBus: RealtimeBus },
): void {
  const { db, env, realtimeBus } = deps;

  app.post(
    "/api/payments/webhook",
    {
      schema: {
        tags: ["Payments"],
        summary: "Process signed payment provider webhook idempotently",
        headers: {
          type: "object",
          properties: {
            "x-signature": { type: "string" },
          },
        },
        body: {
          type: "object",
          required: ["id", "type", "data"],
          properties: {
            id: { type: "string" },
            type: { type: "string", enum: ["payment.succeeded", "payment.failed"] },
            data: {
              type: "object",
              required: ["order_id", "amount"],
              properties: {
                order_id: { type: "string" },
                amount: { type: "number" },
              },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const rawBody = request.rawBody ?? JSON.stringify(request.body ?? {});
      const sigHeader = request.headers["x-signature"];
      const verification = verifyWebhookSignature(
        typeof sigHeader === "string" ? sigHeader : undefined,
        rawBody,
        env.PAYMENT_WEBHOOK_SECRET,
        env.PAYMENT_WEBHOOK_TOLERANCE_SECONDS,
      );

      if (!verification.valid) {
        throw new AppError(401, verification.code, verification.message);
      }

      const parsed = webhookSchema.safeParse(request.body);
      if (!parsed.success) {
        throw new AppError(400, "VALIDATION_ERROR", "Invalid payment webhook payload", {
          issues: parsed.error.issues,
        });
      }

      const event = parsed.data;
      const result = await db.withTransaction(async (client) => {
        // Idempotent event deduplication via primary key on webhook_events.
        const dedup = await client.query(
          `INSERT INTO webhook_events (event_id, event_type, payload)
           VALUES ($1, $2, $3::jsonb)
           ON CONFLICT (event_id) DO NOTHING
           RETURNING event_id`,
          [event.id, event.type, JSON.stringify(event)],
        );

        if (dedup.rowCount === 0) {
          return { duplicate: true, orderId: event.data.order_id, paymentStatus: null };
        }

        const orderRes = await client.query<{ id: string; payment_status: string; status: string }>(
          `SELECT id, payment_status, status FROM orders WHERE id = $1 FOR UPDATE`,
          [event.data.order_id],
        );
        if (orderRes.rows.length === 0) {
          throw new AppError(404, "ORDER_NOT_FOUND", `Order '${event.data.order_id}' not found`);
        }

        const nextPaymentStatus = event.type === "payment.succeeded" ? "SUCCEEDED" : "FAILED";
        await client.query(
          `INSERT INTO payments (id, order_id, amount, status, provider_event_id)
           VALUES ($1, $2, $3, $4, $5)`,
          [`pay_${event.id}`, event.data.order_id, event.data.amount, nextPaymentStatus, event.id],
        );

        await client.query(
          `UPDATE orders
           SET payment_status = $2, updated_at = NOW()
           WHERE id = $1`,
          [event.data.order_id, nextPaymentStatus],
        );

        await client.query(
          `INSERT INTO order_events (order_id, event_type, actor_role, metadata)
           VALUES ($1, $2, 'system', $3::jsonb)`,
          [
            event.data.order_id,
            event.type === "payment.succeeded" ? "PAYMENT_SUCCEEDED" : "PAYMENT_FAILED",
            JSON.stringify({ event_id: event.id, amount: event.data.amount }),
          ],
        );

        return {
          duplicate: false,
          orderId: event.data.order_id,
          paymentStatus: nextPaymentStatus,
        };
      });

      if (!result.duplicate) {
        await realtimeBus.publish(result.orderId, {
          type: "status_changed",
          orderId: result.orderId,
          timestamp: new Date().toISOString(),
          data: { payment_status: result.paymentStatus },
        });
      }

      return reply.code(200).send({
        received: true,
        duplicate: result.duplicate,
        event_id: event.id,
        order_id: result.orderId,
        payment_status: result.paymentStatus,
      });
    },
  );
}
