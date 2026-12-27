import dotenv from "dotenv";
import { z } from "zod";

dotenv.config();

const booleanFromEnv = z
  .string()
  .optional()
  .transform((v) => v === "true" || v === "1" || v === "yes");

const envSchema = z.object({
  PORT: z.coerce.number().int().positive().default(3000),
  HOST: z.string().default("0.0.0.0"),
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
    .default("info"),

  JWT_SECRET: z.string().min(8).default("dev-tomato-live-secret-change-in-production"),
  JWT_EXPIRES_IN: z.string().default("7d"),

  DATABASE_URL: z.string().optional().default(""),
  PGLITE_DATA_DIR: z.string().optional().default(".pglite"),

  REDIS_URL: z.string().optional().default(""),

  PAYMENT_WEBHOOK_SECRET: z.string().min(1).default("whsec_aiopen_r2_test"),
  PAYMENT_WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().positive().default(300),

  ENABLE_EVAL_HOOKS: booleanFromEnv,

  OFFER_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(30),
  RIDER_OFFLINE_SECONDS: z.coerce.number().int().positive().default(60),
  DISPATCH_POLL_MS: z.coerce.number().int().positive().default(250),
  DISPATCH_BATCH_SIZE: z.coerce.number().int().positive().default(20),
  DISPATCH_RADII_KM: z
    .string()
    .default("3,6,10")
    .transform((s) =>
      s
        .split(",")
        .map((n) => Number(n.trim()))
        .filter((n) => Number.isFinite(n) && n > 0),
    ),
  BATCH_DETOUR_KM: z.coerce.number().positive().default(2.0),

  GEMINI_API_KEY: z.string().optional().default(""),
  GEMINI_MODEL: z.string().default("gemini-2.0-flash"),

  RATE_LIMIT_MAX: z.coerce.number().int().positive().default(10000),
  RATE_LIMIT_WINDOW: z.string().default("1 minute"),
});

export type AppEnv = z.infer<typeof envSchema>;

let cachedEnv: AppEnv | null = null;

export function getEnv(): AppEnv {
  if (!cachedEnv) {
    cachedEnv = envSchema.parse(process.env);
  }
  return cachedEnv;
}

export function resetEnvCache(): void {
  cachedEnv = null;
}
