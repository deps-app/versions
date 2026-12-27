// Live integration checks run after deployment, never on pull requests.
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Report } from "../src/report.ts";

const base = process.argv[2];
assert(base, "Usage: node scripts/smoke.ts <preview URL>");
const repo = "/deps-app/versions";

async function request(path: string, status = 200, init?: RequestInit) {
  const response = await fetch(new URL(path, base), {
    ...init, redirect: "manual", signal: AbortSignal.timeout(60000),
  });
  const cache = response.headers.get("x-versions-cache") ?? "-";
  console.log(response.status, cache, init?.method ?? "GET", path);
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
assert.match((await request("/app.css")).headers.get("content-type") ?? "", /text\/css/);
const form = await request("/find", 302, {
  method: "POST", body: new URLSearchParams({ "repo-url": repo.slice(1) }),
});
assert.equal(form.headers.get("location"), repo);

const json = await (await request(repo + "/status.json")).json<Report>();
assert.equal(json.name, "co.deps/versions");
assert.equal(json.stats.total, json.stats["out-of-date"] + json.stats["up-to-date"]);
for (const name of ["compojure", "org.clojure/tools.logging"]) {
  const dep = json.dependencies.dependencies.find(d => d.name === name);
  assert(dep?.["latest-version"], name);
}
const html = await (await request(repo)).text();
assert(html.includes(json.name) && html.includes("org.clojure/tools.logging"));
const status = json.dependencies.stats["is-out-of-date"] ? "out-of-date" : "up-to-date";
for (const ext of ["svg", "png"]) {
  const path = repo + "/status." + ext;
  const image = await request(path);
  assert.match(image.headers.get("content-type") ?? "", /^image\//);
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), readFileSync("resources/public/images/" + status + "." + ext));
  const head = await request(path, 200, { method: "HEAD" });
  assert.equal(head.body, null);
}
for (let attempt = 0; attempt < 4; attempt++) {
  const repeat = await request(repo + "/status.svg?repeat=1");
  if (repeat.headers.get("x-versions-cache") === "HIT") break;
  assert(attempt < 3, "Status badge did not reach the cache");
  await delay(1000);
}

const downloads = await (await request("/reagent-project/reagent/downloads.svg")).text();
assert.match(downloads, />\d+K?<\/text>/);
assert(!downloads.includes("PLACEHOLDER"));
const boot = await (await request("/adzerk-oss/boot-reload/status.json")).json<Report>();
assert(boot.dependencies.stats.total > 0);
const edn = await (await request("/clojure/tools.build/status.json")).json<Report>();
assert(edn.dependencies.stats.total > 0 && edn.profiles.stats.total > 0);
const examples = [...home.matchAll(/src="(\/[^"]+\/status\.svg)"/g)];
assert(examples.length > 0);
for (const [, path] of examples) {
  assert.match(await (await request(path)).text(), /<svg[^>]*[\s\S]*dependencies/);
}
await request("/deps-app/versions/not-a-route", 404);
console.log("Smoke tests passed");
