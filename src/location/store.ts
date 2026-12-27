import { Redis } from "ioredis";
import { haversineKm } from "../realtime/eta.js";

export interface GeoPoint {
  lat: number;
  lng: number;
}

export interface NearbyRider {
  riderId: string;
  distanceKm: number;
  lat: number;
  lng: number;
}

export interface LocationStore {
  readonly mode: "redis" | "memory";
  updateLocation(riderId: string, lat: number, lng: number, tsMs?: number): Promise<void>;
  getLocation(riderId: string): Promise<(GeoPoint & { updatedAtMs: number }) | null>;
  findNearby(lat: number, lng: number, radiusKm: number, limit?: number): Promise<NearbyRider[]>;
  getStaleRiderIds(cutoffMs: number): Promise<string[]>;
  removeRider(riderId: string): Promise<void>;
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

const GEO_KEY = "tomato:riders:geo";
const LAST_SEEN_KEY = "tomato:riders:last_seen";

export function createLocationStore(redisUrl?: string): LocationStore {
  if (redisUrl) {
    const redis = new Redis(redisUrl, {
      maxRetriesPerRequest: 3,
      enableReadyCheck: true,
    });

    return {
      mode: "redis",
      async updateLocation(riderId, lat, lng, tsMs = Date.now()) {
        const pipe = redis.pipeline();
        pipe.geoadd(GEO_KEY, lng, lat, riderId);
        pipe.zadd(LAST_SEEN_KEY, tsMs, riderId);
        await pipe.exec();
      },
      async getLocation(riderId) {
        const [pos, score] = await Promise.all([
          redis.geopos(GEO_KEY, riderId),
          redis.zscore(LAST_SEEN_KEY, riderId),
        ]);
        const entry = pos?.[0];
        if (!entry || entry[0] == null || entry[1] == null) return null;
        return {
          lng: Number(entry[0]),
          lat: Number(entry[1]),
          updatedAtMs: score ? Number(score) : Date.now(),
        };
      },
      async findNearby(lat, lng, radiusKm, limit = 50) {
        // Redis GEOSEARCH returns [member, distance, [lng, lat]]
        const raw = (await redis.call(
          "GEOSEARCH",
          GEO_KEY,
          "FROMLONLAT",
          String(lng),
          String(lat),
          "BYRADIUS",
          String(radiusKm),
          "km",
          "ASC",
          "COUNT",
          String(limit),
          "WITHDIST",
          "WITHCOORD",
        )) as Array<[string, string, [string, string]]>;

        if (!Array.isArray(raw)) return [];
        return raw.map(([riderId, distStr, coords]) => ({
          riderId,
          distanceKm: Number(distStr),
          lng: Number(coords[0]),
          lat: Number(coords[1]),
        }));
      },
      async getStaleRiderIds(cutoffMs) {
        return redis.zrangebyscore(LAST_SEEN_KEY, "-inf", cutoffMs);
      },
      async removeRider(riderId) {
        const pipe = redis.pipeline();
        pipe.zrem(GEO_KEY, riderId);
        pipe.zrem(LAST_SEEN_KEY, riderId);
        await pipe.exec();
      },
      async ping() {
        const pong = await redis.ping();
        return pong === "PONG";
      },
      async close() {
        await redis.quit();
      },
    };
  }

  // In-memory Redis GEO + last_seen ZSET compatible fallback for local dev/tests.
  const entries = new Map<string, { lat: number; lng: number; updatedAtMs: number }>();

  return {
    mode: "memory",
    async updateLocation(riderId, lat, lng, tsMs = Date.now()) {
      entries.set(riderId, { lat, lng, updatedAtMs: tsMs });
    },
    async getLocation(riderId) {
      const e = entries.get(riderId);
      return e ? { ...e } : null;
    },
    async findNearby(lat, lng, radiusKm, limit = 50) {
      const results: NearbyRider[] = [];
      for (const [riderId, e] of entries.entries()) {
        const d = haversineKm(lat, lng, e.lat, e.lng);
        if (d <= radiusKm) {
          results.push({ riderId, distanceKm: d, lat: e.lat, lng: e.lng });
        }
      }
      results.sort((a, b) => a.distanceKm - b.distanceKm);
      return results.slice(0, limit);
    },
    async getStaleRiderIds(cutoffMs) {
      const stale: string[] = [];
      for (const [riderId, e] of entries.entries()) {
        if (e.updatedAtMs <= cutoffMs) stale.push(riderId);
      }
      return stale;
    },
    async removeRider(riderId) {
      entries.delete(riderId);
    },
    async ping() {
      return true;
    },
    async close() {
      entries.clear();
    },
  };
}
