import { buildApp } from "./app.js";

async function main() {
  const ctx = await buildApp();
  ctx.dispatchWorker.start();
  ctx.offlineSweeper.start();

  const shutdown = async (signal: string) => {
    ctx.app.log.info({ signal }, "Shutting down Tomato Live");
    try {
      await ctx.close();
      process.exit(0);
    } catch (err) {
      ctx.app.log.error({ err }, "Error during shutdown");
      process.exit(1);
    }
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await ctx.app.listen({ port: ctx.env.PORT, host: ctx.env.HOST });
  ctx.app.log.info(
    {
      port: ctx.env.PORT,
      db: ctx.db.mode,
      locationStore: ctx.locationStore.mode,
      realtimeBus: ctx.realtimeBus.mode,
      evalHooks: ctx.env.ENABLE_EVAL_HOOKS,
    },
    "Tomato Live server started",
  );
}

main().catch((err) => {
  console.error("Fatal startup error:", err);
  process.exit(1);
});
