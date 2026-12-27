import type { Database } from "../db/pool.js";
import type { LocationStore } from "./store.js";

export interface OfflineSweeperOptions {
  db: Database;
  locationStore: LocationStore;
  offlineSeconds: number;
  intervalMs?: number;
  logger?: { info: (obj: unknown, msg?: string) => void; error: (obj: unknown, msg?: string) => void };
}

/**
 * Periodically evicts riders who have not pinged within `offlineSeconds` (default 60s)
 * from the active GEO index and marks them offline in PostgreSQL.
 */
export class OfflineSweeper {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(private readonly opts: OfflineSweeperOptions) {}

  start(): void {
    if (this.timer) return;
    const interval = this.opts.intervalMs ?? 5_000;
    this.timer = setInterval(() => {
      void this.sweepOnce();
    }, interval);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async sweepOnce(nowMs: number = Date.now()): Promise<string[]> {
    if (this.running) return [];
    this.running = true;
    try {
      const cutoffMs = nowMs - this.opts.offlineSeconds * 1000;
      const staleIds = await this.opts.locationStore.getStaleRiderIds(cutoffMs);
      if (staleIds.length === 0) return [];

      await Promise.all(staleIds.map((id) => this.opts.locationStore.removeRider(id)));

      await this.opts.db.query(
        `UPDATE riders
         SET is_online = FALSE, updated_at = NOW()
         WHERE id = ANY($1::text[]) AND is_online = TRUE`,
        [staleIds],
      );

      this.opts.logger?.info(
        { count: staleIds.length, riderIds: staleIds },
        "Marked silent riders offline",
      );
      return staleIds;
    } catch (err) {
      this.opts.logger?.error({ err }, "Offline sweeper error");
      return [];
    } finally {
      this.running = false;
    }
  }
}
