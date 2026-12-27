import { EventEmitter } from "node:events";
import { Redis } from "ioredis";

export interface TrackingEvent {
  type:
    | "snapshot"
    | "status_changed"
    | "rider_assigned"
    | "rider_location"
    | "eta_updated"
    | "offer_created";
  orderId: string;
  timestamp: string;
  data: Record<string, unknown>;
}

export type TrackingListener = (event: TrackingEvent) => void;

export interface RealtimeBus {
  readonly mode: "redis" | "memory";
  publish(orderId: string, event: TrackingEvent): Promise<void>;
  subscribe(orderId: string, listener: TrackingListener): () => void;
  close(): Promise<void>;
}

const channelFor = (orderId: string) => `tomato:order:${orderId}`;

export function createRealtimeBus(redisUrl?: string): RealtimeBus {
  const emitter = new EventEmitter();
  emitter.setMaxListeners(0);

  if (redisUrl) {
    const pub = new Redis(redisUrl, { maxRetriesPerRequest: 3 });
    const sub = new Redis(redisUrl, { maxRetriesPerRequest: 3 });
    const activeChannels = new Map<string, number>();

    sub.on("message", (channel: string, message: string) => {
      try {
        const parsed = JSON.parse(message) as TrackingEvent;
        emitter.emit(channel, parsed);
      } catch {
        // Ignore malformed pubsub messages.
      }
    });

    return {
      mode: "redis",
      async publish(orderId, event) {
        await pub.publish(channelFor(orderId), JSON.stringify(event));
      },
      subscribe(orderId, listener) {
        const ch = channelFor(orderId);
        const count = activeChannels.get(ch) ?? 0;
        activeChannels.set(ch, count + 1);
        if (count === 0) {
          void sub.subscribe(ch);
        }
        emitter.on(ch, listener);
        return () => {
          emitter.off(ch, listener);
          const next = (activeChannels.get(ch) ?? 1) - 1;
          if (next <= 0) {
            activeChannels.delete(ch);
            void sub.unsubscribe(ch);
          } else {
            activeChannels.set(ch, next);
          }
        };
      },
      async close() {
        emitter.removeAllListeners();
        await Promise.all([pub.quit(), sub.quit()]);
      },
    };
  }

  return {
    mode: "memory",
    async publish(orderId, event) {
      emitter.emit(channelFor(orderId), event);
    },
    subscribe(orderId, listener) {
      const ch = channelFor(orderId);
      emitter.on(ch, listener);
      return () => {
        emitter.off(ch, listener);
      };
    },
    async close() {
      emitter.removeAllListeners();
    },
  };
}
