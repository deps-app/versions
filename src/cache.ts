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

  put(path: string, response: Response, ttl: number) {
    const stored = new Response(response.body, response);
    stored.headers.set("Cache-Control", "public, max-age=" + ttl);
    this.ctx.waitUntil(this.store.put(this.key(path), stored)
      .catch(() => console.warn("Cache write failed")));
  }

  json(path: string, value: unknown, ttl: number) {
    this.put(path, Response.json(value), ttl);
  }
}
