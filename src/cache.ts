export const hour = 3600;
export type Store = Pick<Cache, "match" | "put">;

export class EdgeCache {
  private origin: string;
  private store: Store;
  private ctx: Pick<ExecutionContext, "waitUntil">;

  constructor(origin: string, store: Store, ctx: Pick<ExecutionContext, "waitUntil">) {
    this.origin = origin;
    this.store = store;
    this.ctx = ctx;
  }

  private key(path: string) {
    return this.origin + "/_versions/v1/" + path;
  }

  async get(path: string) {
    try {
      return await this.store.match(this.key(path));
    } catch {
      return undefined;
    }
  }

  defer(promise: Promise<unknown>, cache: "edge" | "releases") {
    this.ctx.waitUntil(promise.catch(() => console.warn({ event: "versions_cache_write_failed", cache })));
  }

  put(path: string, response: Response, ttl: number) {
    const stored = new Response(response.body, response);
    stored.headers.set("Cache-Control", "public, max-age=" + ttl);
    this.defer(this.store.put(this.key(path), stored), "edge");
  }

  json(path: string, value: unknown, ttl: number) {
    this.put(path, Response.json(value), ttl);
  }
}
