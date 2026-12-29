import { EdgeCache } from "./cache.ts";
import { notModified } from "./conditional.ts";
import { downloads, lookup, Pending, type Fetch, type Releases } from "./lookup.ts";
import { Measurements } from "./metrics.ts";
import { projectPage, type ReportAssets } from "./views.ts";

type Bindings = { VERSION: { id: string }; ASSETS: Pick<Fetcher, "fetch">; RELEASES?: Releases };
type Env = Bindings & { assets: ReportAssets };
const route = /^\/([\w-][\w.-]{0,99})\/(?!\.{1,2}(?:\/|$))([\w.-]{1,100})(?:\/(status\.svg|status\.png|status\.json|downloads\.svg))?\/?$/;
const headers = {
  "Referrer-Policy": "strict-origin",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "SAMEORIGIN",
};

function redirect(location: string) {
  return new Response(null, { status: 302, headers: { Location: location } });
}

async function find(request: Request) {
  if (!request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")
      || Number(request.headers.get("content-length") ?? Infinity) > 4096) {
    return new Response("Expected a repository name", { status: 400 });
  }
  const slug = new URLSearchParams(await request.text()).get("repo-url")?.trim()
    .replace(/^https:\/\/github\.com\//i, "").replace(/\/$/, "");
  const match = route.exec("/" + slug);
  return match && !match[3] ? redirect("/" + match[1] + "/" + match[2]) : redirect("/");
}

async function badge(env: Env, origin: string, file: string, count?: string | null) {
  const asset = await env.ASSETS.fetch(origin + "/images/" + file);
  if (!asset.ok) throw new Error("Missing badge template");
  const body = count ? (await asset.text()).replaceAll("PLACEHOLDER", count) : asset.body;
  return new Response(body, { headers: {
    "Content-Type": file.endsWith(".png") ? "image/png" : "image/svg+xml",
    ...(count ? { "X-Clojars-Downloads": count } : {}),
    "Last-Modified": new Date().toUTCString(),
  } });
}

function secondsLeft(expires: number) {
  return Math.max(0, Math.floor((expires - Date.now()) / 1000));
}

function clientResponse(request: Request, response: Response, file: string, metrics: Measurements) {
  const headers = new Headers(response.headers);
  const remaining = secondsLeft(Number(headers.get("X-Versions-Expires")));
  headers.delete("X-Versions-Expires");
  headers.delete("Age");
  if (headers.get("X-Versions-Cache") === "STALE") {
    metrics.rendered = "stale";
    metrics.stale = 1;
  } else {
    headers.set("X-Versions-Cache", metrics.rendered.toUpperCase());
  }

  const maxAge = file === "index" || file === "status.json" ? Math.min(300, remaining) : remaining;
  const revalidate = Math.min(30, remaining - maxAge);
  headers.set("Cache-Control", "public, max-age=" + maxAge +
    (revalidate ? ", stale-while-revalidate=" + revalidate : ""));

  if (notModified(request.headers, headers)) {
    headers.delete("Content-Length");
    return new Response(null, { status: 304, headers });
  }
  return new Response(response.body, { headers });
}

async function render(request: Request, env: Env, cache: EdgeCache, fetcher: Fetch, metrics: Measurements) {
  const url = new URL(request.url);
  const match = route.exec(url.pathname);
  if (match) metrics.route = (match[3] ?? "index") as Measurements["route"];
  else if (url.pathname === "/") metrics.route = "home";
  else if (url.pathname === "/find") metrics.route = "find";
  if (url.hostname === "versions.deps.co" && url.protocol === "http:") {
    url.protocol = "https:";
    return Response.redirect(url.href, 301);
  }
  if (request.method === "POST" && url.pathname === "/find") return find(request);
  if (!["GET", "HEAD"].includes(request.method)) return new Response(null, { status: 405 });
  if (url.pathname === "/") return env.ASSETS.fetch(request);
  if (!match) return /^\/[^/]+$/.test(url.pathname) ? redirect("/") : new Response(null, { status: 404 });

  const [, owner, repo, file = "index"] = match;
  // Ignore query strings and request headers, including Range, on cache reads.
  const slug = owner + "/" + repo;
  const path = "view/" + env.VERSION.id + "/" + (file === "downloads.svg" ? slug : slug.toLowerCase()) + "/" + file;
  let response = await cache.get(path);
  metrics.rendered = response ? "hit" : "miss";
  if (!response) {
    const isBadge = file === "status.svg" || file === "status.png";
    const data = file === "downloads.svg"
      ? await downloads(cache, fetcher, owner, repo, metrics)
      : await lookup(cache, fetcher, owner, repo, isBadge, { releases: env.RELEASES, metrics });
    if ("missing" in data) {
      if (file === "index") return redirect("/");
      const ttl = Math.min(300, secondsLeft(data.expires));
      return new Response("Project not found", { status: 404, headers: { "Cache-Control": "public, max-age=" + ttl } });
    }
    if ("count" in data) {
      response = await badge(env, url.origin, data.count ? file : "no-downloads.svg", data.count);
    } else if ("outdated" in data || isBadge) {
      const outdated = "outdated" in data ? data.outdated : data.project.dependencies.stats["is-out-of-date"];
      response = await badge(env, url.origin, (outdated ? "out-of-date" : "up-to-date") + file.slice(-4));
    } else if (file === "status.json") {
      response = Response.json(data.project);
    } else {
      response = new Response(projectPage(data.project, env.assets), { headers: { "Content-Type": "text/html; charset=utf-8" } });
    }
    const body = await response.arrayBuffer();
    const digest = await crypto.subtle.digest("SHA-256", body);
    response = new Response(body, response);
    response.headers.set("ETag", `W/"${btoa(String.fromCharCode(...new Uint8Array(digest)))}"`);
    response.headers.set("X-Versions-Expires", String(data.expires));
    if (data.stale) response.headers.set("X-Versions-Cache", "STALE");
    const ttl = secondsLeft(data.expires);
    if (ttl > 0) cache.put(path, response.clone(), ttl);
  }
  return clientResponse(request, response, file, metrics);
}

export async function handle(request: Request, env: Env, cache: EdgeCache, fetcher: Fetch, metrics = new Measurements()) {
  let response: Response;
  try {
    response = await render(request, env, cache, fetcher, metrics);
  } catch (error) {
    if (error instanceof Pending) {
      response = new Response("Checking dependencies. Please retry shortly.", {
        status: 503, headers: { "Cache-Control": "no-store", "Retry-After": "2" },
      });
      // Resume larger projects automatically in a browser, with a hard stop
      // if the local cache is unavailable. API clients use Retry-After.
      const url = new URL(request.url);
      const attempt = Number(url.searchParams.get("retry"));
      if (!route.exec(url.pathname)?.[3] && Number.isInteger(attempt) && attempt >= 0 && attempt < 3) {
        response.headers.set("Refresh", `2; url=${url.pathname}?retry=${attempt + 1}`);
      }
    } else {
      response = new Response("Unable to check dependencies.", {
        status: 502, headers: { "Cache-Control": "no-store", "Retry-After": "60" },
      });
    }
  }
  const result = new Response(request.method === "HEAD" ? null : response.body, response);
  result.headers.set("X-Versions-Release", env.VERSION.id);
  for (const [name, value] of Object.entries(headers)) result.headers.set(name, value);
  const url = new URL(request.url);
  const report = url.pathname !== "/" && result.headers.get("Content-Type")?.startsWith("text/html");
  result.headers.set("Content-Security-Policy",
    `script-src '${report ? "self" : "none"}'; base-uri 'none'; form-action 'self'; object-src 'none'`);
  if (url.hostname === "versions.deps.co") {
    result.headers.set("Strict-Transport-Security", "max-age=31536000");
  }
  metrics.status = result.status;
  return result;
}

export function createWorker(assets: ReportAssets) {
  return {
    async fetch(request, env, ctx) {
      const cache = new EdgeCache(new URL(request.url).origin, caches.default, ctx);
      const metrics = new Measurements();
      const response = await handle(request, { ...env, assets }, cache, fetch, metrics);
      console.log({ ...metrics });
      return response;
    },
  } satisfies ExportedHandler<Bindings>;
}
