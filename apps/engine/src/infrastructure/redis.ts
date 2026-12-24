import { Redis } from "ioredis";

export interface RedisPair {
  /** Commands + PUBLISH. Fails fast while Redis is unreachable. */
  publisher: Redis;
  /** Dedicated connection for SUBSCRIBE (must never have a per-request retry limit). */
  subscriber: Redis;
}

/**
 * Two connections is the minimum Redis pub/sub needs: a connection in
 * subscribe mode cannot publish. Connection errors are logged, never thrown,
 * so a Redis outage degrades device calls instead of crashing the engine.
 */
export function createRedisPair(url: string, name: string): RedisPair {
  const common = {
    connectionName: name,
    maxRetriesPerRequest: 2,
    enableOfflineQueue: true,
    retryStrategy: (times: number) => Math.min(times * 200, 5000),
    lazyConnect: false,
  } as const;
  const publisher = new Redis(url, common);
  const subscriber = new Redis(url, { ...common, maxRetriesPerRequest: null });
  for (const client of [publisher, subscriber]) {
    client.on("error", (error) => console.error(`[redis] ${name}: ${error.message}`));
  }
  return { publisher, subscriber };
}

export async function closeRedisPair(pair: RedisPair): Promise<void> {
  await Promise.allSettled([pair.publisher.quit(), pair.subscriber.quit()]);
}
