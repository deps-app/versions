// Live integration checks run after deployment, never on pull requests.
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Report } from "../src/report.ts";

const base = process.argv[2];
assert(base, "Usage: node scripts/smoke.ts <preview URL>");
const repo = "/clojurewerkz/elastisch";
let retriesRemaining = 2;

async function request(path: string, status = 200, init?: RequestInit) {
  const method = init?.method ?? "GET";
  async function send() {
    const response = await fetch(new URL(path, base), {
      ...init, redirect: "manual", signal: AbortSignal.timeout(60000),
    });
    const cache = response.headers.get("x-versions-cache") ?? "-";
    console.log(response.status, cache, method, path);
    return response;
  }

  let response = await send();
  const retryAfter = response.headers.get("Retry-After") ?? "";
  if (response.status === 502 && (method === "GET" || method === "HEAD") &&
      retriesRemaining > 0 && /^\d+$/.test(retryAfter) && Number(retryAfter) <= 60) {
    retriesRemaining--;
    await response.body?.cancel();
    console.log("Retrying", method, path, "after", retryAfter, "seconds");
    await delay(Number(retryAfter) * 1000);
    response = await send();
  }
  assert.equal(response.status, status, path);
  return response;
}

// Wait for the new release to reach this edge before checking its content.
const version = process.argv[3];
if (version) {
  for (let attempt = 0; attempt < 20; attempt++) {
    const response = await fetch(new URL("/_release", base), {
      method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(10000),
    });
    if (response.headers.get("x-versions-release") === version) break;
    assert(attempt < 19, "Worker version did not propagate: " + version);
    await delay(3000);
  }
}

const home = await (await request("/")).text();
assert.match(home, /Leiningen, Boot, and deps.edn/);
const stylesheet = home.match(/<link\b[^>]*href="(\/assets\/app-[A-Za-z0-9_-]+\.css)"/);
assert(stylesheet);
const css = await request(stylesheet[1]);
assert.match(css.headers.get("content-type") ?? "", /text\/css/);
assert.equal(css.headers.get("cache-control"), "public, max-age=86400");
const fonts = [...(await css.text()).matchAll(/url\((["']?)(\/fonts\/[^"'()\s]+\.woff2)\1\)/g)];
assert(fonts.length > 0);
for (const [, , path] of fonts) {
  const font = await request(path, 200, { method: "HEAD" });
  assert.equal(font.headers.get("cache-control"), "public, max-age=2592000");
}
const form = await request("/find", 302, {
  method: "POST", body: new URLSearchParams({ "repo-url": repo.slice(1) }),
});
assert.equal(form.headers.get("location"), repo);

const json = await (await request(repo + "/status.json")).json<Report>();
assert.equal(json.name, repo.slice(1));
assert.equal(json.stats.total, json.stats["out-of-date"] + json.stats["up-to-date"] + json.stats.excluded);
for (const name of ["cheshire", "org.elasticsearch/elasticsearch"]) {
  const dep = json.dependencies.dependencies.find(d => d.name === name);
  assert(dep?.["latest-version"], name);
}
const html = await (await request(repo)).text();
assert(html.includes(json.name) && html.includes("org.elasticsearch/elasticsearch"));
assert(html.includes(`href="${stylesheet[1]}"`));
const status = json.dependencies.stats["is-out-of-date"] ? "out-of-date" : "up-to-date";
for (const ext of ["svg", "png"]) {
  const path = repo + "/status." + ext;
  const image = await request(path);
  assert.match(image.headers.get("content-type") ?? "", /^image\//);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), readFileSync("public/images/" + status + "." + ext));
  const head = await request(path, 200, { method: "HEAD" });
  assert.equal(head.body, null);
  const etag = image.headers.get("etag");
  assert(etag);
  const unchanged = await request(path, 304, { headers: { "If-None-Match": etag } });
  assert.equal(unchanged.body, null);
  assert.equal(unchanged.headers.get("etag"), etag);
  assert.match(unchanged.headers.get("cache-control") ?? "", /max-age=\d+/);
}
for (let attempt = 0; attempt < 4; attempt++) {
  const repeat = await request(repo + "/status.svg?repeat=1");
  if (repeat.headers.get("x-versions-cache") === "HIT") break;
  assert(attempt < 3, "Status badge did not reach the cache");
  await delay(1000);
}

const downloads = await (await request("/reagent-project/reagent/downloads.svg")).text();
assert.match(downloads, />\d+[KMBT]?<\/text>/);
assert(!downloads.includes("PLACEHOLDER"));
const boot = await (await request("/adzerk-oss/boot-reload/status.json")).json<Report>();
assert(boot.dependencies.stats.total > 0);
const edn = await (await request("/clojure/tools.build/status.json")).json<Report>();
assert(edn.dependencies.stats.total > 0 && edn.profiles.stats.total > 0);
const badges = [...home.matchAll(/<img\b[^>]*src="(\/[^"]+\/status\.svg)"/g)];
assert(badges.length > 0);
for (const [, path] of badges) {
  assert.match(await (await request(path)).text(), /<svg[^>]*[\s\S]*dependencies/);
}
const script = html.match(/<script\b[^>]*src="(\/assets\/report-[A-Za-z0-9_-]+\.js)"/);
assert(script);
const js = await request(script[1]);
assert.match(js.headers.get("content-type") ?? "", /javascript/);
assert.equal(js.headers.get("cache-control"), "public, max-age=86400");
await request(repo + "/not-a-route", 404);
console.log("Smoke tests passed");
