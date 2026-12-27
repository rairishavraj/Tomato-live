import { readFile } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyInstance } from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import { getEnv, type AppEnv } from "./config/env.js";
import { runMigrations } from "./db/migrate.js";
import { createDatabase, type Database } from "./db/pool.js";
import { OfflineSweeper } from "./location/offline-sweeper.js";
import { createLocationStore, type LocationStore } from "./location/store.js";
import { AppError, formatErrorBody } from "./modules/auth/errors.js";
import { registerAuthRoutes } from "./modules/auth/routes.js";
import { registerRbacRoutes } from "./modules/auth/rbac-routes.js";
import { DispatchWorker } from "./modules/dispatch/worker.js";
import { registerEvalRoutes } from "./modules/eval/routes.js";
import { registerOrderRoutes } from "./modules/orders/routes.js";
import { OrderService } from "./modules/orders/service.js";
import { registerPaymentRoutes } from "./modules/payments/webhook.js";
import { registerRiderRoutes } from "./modules/riders/routes.js";
import { registerSupportRoutes } from "./modules/support/routes.js";
import { createRealtimeBus, type RealtimeBus } from "./realtime/bus.js";
import { registerRealtimeRoutes } from "./realtime/sse.js";

export interface AppContext {
  app: FastifyInstance;
  db: Database;
  env: AppEnv;
  locationStore: LocationStore;
  realtimeBus: RealtimeBus;
  dispatchWorker: DispatchWorker;
  offlineSweeper: OfflineSweeper;
  close: () => Promise<void>;
}

export async function buildApp(overrides?: Partial<AppEnv>): Promise<AppContext> {
  const env: AppEnv = { ...getEnv(), ...overrides };

  const app = Fastify({
    logger:
      env.NODE_ENV === "test"
        ? false
        : {
            level: env.LOG_LEVEL,
          },
  });

  // Preserve exact raw JSON body so HMAC-SHA256 webhook signatures match byte-for-byte.
  app.addContentTypeParser(
    "application/json",
    { parseAs: "string" },
    (request, body, done) => {
      const raw = typeof body === "string" ? body : body.toString("utf8");
      request.rawBody = raw;
      if (!raw || raw.trim() === "") {
        done(null, {});
        return;
      }
      try {
        done(null, JSON.parse(raw));
      } catch (err) {
        const parseErr = err as Error & { statusCode?: number };
        parseErr.statusCode = 400;
        done(parseErr, undefined);
      }
    },
  );

  // Uniform error response format across the entire API.
  app.setErrorHandler((err, _request, reply) => {
    if (err instanceof AppError) {
      return reply
        .code(err.statusCode)
        .send(formatErrorBody(err.code, err.message, err.details));
    }

    const fastifyErr = err as { statusCode?: number; code?: string; message?: string };
    const statusCode = fastifyErr.statusCode ?? 500;
    const code =
      statusCode === 429
        ? "RATE_LIMITED"
        : statusCode === 400
          ? "BAD_REQUEST"
          : fastifyErr.code ?? "INTERNAL_ERROR";

    if (statusCode >= 500) {
      app.log.error({ err }, "Unhandled server error");
    }

    return reply
      .code(statusCode)
      .send(
        formatErrorBody(
          code,
          statusCode >= 500 ? "Internal server error" : fastifyErr.message ?? "Request failed",
        ),
      );
  });

  app.setNotFoundHandler((_request, reply) => {
    return reply
      .code(404)
      .send(formatErrorBody("NOT_FOUND", "The requested endpoint does not exist"));
  });

  await app.register(cors, { origin: true });

  // Bonus: rate limiting keyed per actor (or IP when unauthenticated)
  // so load simulators running 100+ actors from one IP never collide.
  await app.register(rateLimit, {
    max: env.RATE_LIMIT_MAX,
    timeWindow: env.RATE_LIMIT_WINDOW,
    keyGenerator: (req) => {
      const auth = req.headers.authorization;
      if (typeof auth === "string" && auth.toLowerCase().startsWith("bearer ")) {
        return `tok:${auth.slice(-16)}`;
      }
      return `ip:${req.ip}`;
    },
    errorResponseBuilder: (_req, context) =>
      new AppError(
        429,
        "RATE_LIMITED",
        `Rate limit exceeded (${context.max} requests per ${context.after})`,
      ),
  });

  await app.register(swagger, {
    openapi: {
      info: {
        title: "Tomato Live API",
        description:
          "Order dispatch, rider location ingestion, payment webhooks, live SSE tracking, and grounded AI support.",
        version: "1.0.0",
      },
      components: {
        securitySchemes: {
          bearerAuth: {
            type: "http",
            scheme: "bearer",
            bearerFormat: "JWT",
          },
        },
      },
    },
  });

  await app.register(swaggerUi, {
    routePrefix: "/docs",
    uiConfig: {
      docExpansion: "list",
      deepLinking: false,
    },
  });

  // Initialize infrastructure adapters (Postgres / PGlite, Redis / memory).
  const db = await createDatabase(env);
  await runMigrations(db);
  const locationStore = createLocationStore(env.REDIS_URL || undefined);
  const realtimeBus = createRealtimeBus(env.REDIS_URL || undefined);

  const dispatchWorker = new DispatchWorker({
    db,
    env,
    locationStore,
    realtimeBus,
    logger: app.log,
  });

  const offlineSweeper = new OfflineSweeper({
    db,
    locationStore,
    offlineSeconds: env.RIDER_OFFLINE_SECONDS,
    intervalMs: 5_000,
    logger: app.log,
  });

  const orderService = new OrderService({
    db,
    locationStore,
    realtimeBus,
    onDispatchEnqueued: () => dispatchWorker.wake(),
  });

  const publicDir = resolve(fileURLToPath(new URL("../public", import.meta.url)));
  const mimeTypes: Record<string, string> = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".json": "application/json; charset=utf-8",
  };

  const sendStaticFile = async (relPath: string, reply: { code: (n: number) => { type: (t: string) => { send: (d: unknown) => unknown } }; type: (t: string) => { send: (d: unknown) => unknown } }) => {
    const safeRel = normalize(relPath).replace(/^(\.\.(\/|\\|$))+/, "");
    const fullPath = join(publicDir, safeRel);
    if (!fullPath.startsWith(publicDir)) {
      return reply.code(403).type("application/json").send(formatErrorBody("FORBIDDEN", "Invalid asset path"));
    }
    try {
      const content = await readFile(fullPath);
      const mime = mimeTypes[extname(fullPath)] ?? "application/octet-stream";
      return reply.type(mime).send(content);
    } catch {
      return reply.code(404).type("application/json").send(formatErrorBody("NOT_FOUND", "Asset not found"));
    }
  };

  // Health & root endpoints (browsers get the live UI; API clients get JSON).
  app.get("/", async (request, reply) => {
    const accept = String(request.headers.accept ?? "");
    if (accept.includes("text/html")) {
      return sendStaticFile("index.html", reply);
    }
    return {
      name: "Tomato Live API",
      status: "ok",
      ui: "/ui",
      docs: "/docs",
      health: "/health",
    };
  });

  app.get("/ui", async (_request, reply) => sendStaticFile("index.html", reply));
  app.get("/ui/", async (_request, reply) => sendStaticFile("index.html", reply));
  app.get("/auth", async (_request, reply) => sendStaticFile("auth.html", reply));
  app.get("/signin", async (_request, reply) => sendStaticFile("auth.html", reply));
  app.get("/signup", async (_request, reply) => sendStaticFile("auth.html", reply));
  app.get("/ui/*", async (request, reply) => {
    const wildcard = (request.params as { "*": string })["*"] || "index.html";
    return sendStaticFile(wildcard, reply);
  });

  app.get(
    "/health",
    {
      schema: {
        tags: ["System"],
        summary: "Liveness and backing store status",
      },
    },
    async () => {
      const [dbOk, locOk] = await Promise.all([db.ping(), locationStore.ping()]);
      return {
        status: dbOk && locOk ? "ok" : "degraded",
        db: { mode: db.mode, ok: dbOk },
        location_store: { mode: locationStore.mode, ok: locOk },
        realtime_bus: { mode: realtimeBus.mode },
        eval_hooks_enabled: env.ENABLE_EVAL_HOOKS,
        uptime_seconds: Math.round(process.uptime()),
      };
    },
  );

  // Register modular feature routes.
  registerAuthRoutes(app, { db, env, locationStore });
  registerRbacRoutes(app, { db, env });
  registerEvalRoutes(app, { db, env, locationStore });
  registerOrderRoutes(app, { env, orderService });
  registerPaymentRoutes(app, { db, env, realtimeBus });
  registerRiderRoutes(app, { db, env, locationStore, realtimeBus });
  registerRealtimeRoutes(app, { db, env, locationStore, realtimeBus });
  registerSupportRoutes(app, { db, env, locationStore });

  await app.ready();

  const close = async () => {
    dispatchWorker.stop();
    offlineSweeper.stop();
    await app.close();
    await Promise.all([locationStore.close(), realtimeBus.close(), db.close()]);
  };

  return {
    app,
    db,
    env,
    locationStore,
    realtimeBus,
    dispatchWorker,
    offlineSweeper,
    close,
  };
}
