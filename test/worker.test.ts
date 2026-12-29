import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import { EdgeCache } from "../src/cache.ts";
import { createWorker, handle } from "../src/index.ts";
import { Measurements } from "../src/metrics.ts";
import type { Releases } from "../src/lookup.ts";
import type { Report } from "../src/report.ts";
import { home } from "../src/views.ts";

const assets = { css: "/test.css", script: "/test.js" };
const origin = "https://versions.deps.co";
const missing = () => new Response(null, { status: 404 });
const xml = (v: string) => new Response(`<metadata><version>${v}</version></metadata>`);

function worker(upstream: (url: string) => Response | Promise<Response>, releases?: Releases) {
  const requests: string[] = [];
  const entries = new Map<string, { body: Response; expires: number }>();
  const writes: Promise<unknown>[] = [];
  let cacheCalls = 0;
  const cache = new EdgeCache(origin, {
    async match(key) {
      cacheCalls++;
      const entry = entries.get(String(key));
      if (entry && entry.expires > Date.now()) return entry.body.clone();
    },
    async put(key, body) {
      cacheCalls++;
      const age = Number(body.headers.get("Cache-Control")?.split("=")[1]);
      entries.set(String(key), { body, expires: Date.now() + age * 1000 });
    },
  }, { waitUntil(promise) { writes.push(promise); } });
  const env = { assets, RELEASES: releases, VERSION: { id: "test" }, ASSETS: { async fetch(input: RequestInfo | URL) {
    const url = new URL(String(input));
    return new Response(readFileSync("public" + url.pathname));
  } } };
  async function get(path: string, init?: RequestInit, metrics?: Measurements) {
    const request = new Request(origin + path, init);
    const result = await handle(request, env, cache, async (url, options) => {
      requests.push(url);
      assert.equal(options.redirect, "manual");
      assert.equal(options.cf?.cacheEverything, true);
      return upstream(url);
    }, metrics);
    await Promise.all(writes);
    return result;
  }
  return { get, requests, entries, env, calls: () => cacheCalls + requests.length };
}

test("static home and search form preserve repository paths and reject offsite redirects", async () => {
  const { get, requests } = worker(missing);
  assert.match(home(), /Leiningen, Boot, and deps.edn/);
  for (const [slug, location] of [
    ["fo-o/bar.baz", "/fo-o/bar.baz"], ["https://github.com/A/b/", "/A/b"],
    ["//evil.com", "/"], ["a/..", "/"], ["foo/bar/status.svg", "/"],
  ]) {
    const body = new URLSearchParams({ "repo-url": slug }).toString();
    const result = await get("/find", { method: "POST", body, headers: {
      "Content-Type": "application/x-www-form-urlencoded", "Content-Length": String(body.length),
    } });
    assert.equal(result.headers.get("Location"), location);
  }
  assert.equal((await get("/invalid")).status, 302);
  assert.equal((await get("/user/repo/invalid")).status, 404);
  assert.equal((await get("/user/repo", { method: "PUT" })).status, 405);
  assert.equal(requests.length, 0);
});

test("HTML, JSON, PNG and SVG reuse the same report and cache GETs independently of queries and HEAD", async () => {
  const { get, requests } = worker(url => {
    if (url.endsWith("/HEAD/project.clj")) return new Response(`
      (defproject org/pkg "1" :description "<script>bad()</script>"
        :dependencies [[foo/a "1.0"] [foo/a "2.0" :exclusions [test]]]
        :plugins [[foo/a "3.0"]] :profiles {:dev {:plugins [[foo/a "1.0"]]}})`);
    return url.includes("clojars.org") ? xml("1.5") : xml("2.0");
  });
  const json = await get("/Org/pkg/status.json");
  const data = await json.json<Report>();
  assert.equal(data.github.url, "https://github.com/Org/pkg");
  assert.equal(data.dependencies.stats["out-of-date"], 1);
  assert.equal(data.dependencies.dependencies[0]["latest-version"], "2.0");
  assert.equal(data.plugins.stats["up-to-date"], 1);
  assert.equal(data.profiles.profiles?.dev.stats.total, 1);
  assert.deepEqual(data.stats, { total: 4, excluded: 0, "up-to-date": 2, "out-of-date": 2, "is-up-to-date": false, "is-out-of-date": true });
  assert.equal(requests.length, 3);
  const html = await (await get("/Org/pkg")).text();
  assert.match(html, /&lt;script&gt;bad/);
  assert.ok(html.includes('<a href="https://github.com/Org/pkg">View on GitHub</a>'));
  assert.ok(html.includes("[![Dependencies Status](https://versions.deps.co/Org/pkg/status.svg)](https://versions.deps.co/Org/pkg)"));
  const head = await get("/org/PKG/status.svg", { method: "HEAD" });
  assert.equal(await head.text(), "");
  assert.ok(head.headers.has("Last-Modified"));
  const svg = await get("/Org/pkg/status.svg?cachebust=1");
  assert.equal(svg.headers.get("X-Versions-Cache"), "HIT");
  assert.equal(svg.headers.get("Content-Type"), "image/svg+xml");
  assert.match(await svg.text(), /out of date/);
  const png = await get("/Org/pkg/status.png");
  assert.equal(png.headers.get("Content-Type"), "image/png");
  assert.deepEqual(Buffer.from(await png.arrayBuffer()), readFileSync("public/images/out-of-date.png"));
  assert.equal(requests.length, 3);
});

test("conditional reads preserve the cached body and the original freshness deadline", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { get, requests } = worker(url => url.includes("clojars.org/api/")
    ? Response.json({ downloads: 42 }) : new Response('(defproject app "1" :dependencies [])'));
  for (const [file, policy] of [
    ["", "300, stale-while-revalidate=30"], ["/status.json", "300, stale-while-revalidate=30"],
    ["/status.svg", "1800"], ["/status.png", "1800"], ["/downloads.svg", "86400"],
  ]) {
    const path = "/conditional/pkg" + file;
    const first = await get(path);
    const tag = first.headers.get("ETag");
    assert.ok(tag);
    assert.equal(first.headers.get("Cache-Control"), "public, max-age=" + policy);
    const before = requests.length;
    for (const method of ["GET", "HEAD"]) {
      const unchanged = await get(path, { method, headers: { "If-None-Match": tag } });
      assert.equal(unchanged.status, 304);
      assert.equal(unchanged.body, null);
      assert.equal(unchanged.headers.get("ETag"), tag);
      assert.equal(unchanged.headers.get("Cache-Control"), first.headers.get("Cache-Control"));
      assert.equal(unchanged.headers.get("X-Versions-Expires"), null);
    }
    const modified = first.headers.get("Last-Modified");
    if (modified) {
      const byDate = await get(path, { headers: { "If-Modified-Since": modified } });
      assert.equal(byDate.status, 304);
    }
    const again = await get(path, { headers: { "If-None-Match": '"different"' } });
    assert.equal(again.status, 200);
    assert.deepEqual(await again.arrayBuffer(), await first.arrayBuffer());
    assert.equal(requests.length, before);
  }
  t.mock.timers.tick(1490_000);
  const report = await get("/conditional/pkg");
  assert.equal(report.headers.get("Cache-Control"), "public, max-age=300, stale-while-revalidate=10");
  t.mock.timers.tick(300_000);
  for (const file of ["", "/status.json", "/status.svg", "/status.png"]) {
    const result = await get("/conditional/pkg" + file, { headers: { "If-None-Match": "*" } });
    assert.equal(result.status, 304);
    assert.equal(result.headers.get("Cache-Control"), "public, max-age=10");
  }
});

test("download validators survive re-rendering and change with the displayed count", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let downloads = 42;
  const { get, requests } = worker(() => Response.json({ downloads }));
  const path = "/daily/pkg/downloads.svg";
  const first = await get(path);
  const tag = first.headers.get("ETag")!;
  const headers = { "If-None-Match": tag };
  t.mock.timers.tick(86400_000 - 5000);
  const almost = await get(path, { headers });
  assert.equal(almost.headers.get("Cache-Control"), "public, max-age=5");
  assert.equal(requests.length, 1);
  t.mock.timers.tick(5000);
  const same = await get(path, { headers });
  assert.equal(same.status, 304);
  assert.equal(same.headers.get("Cache-Control"), "public, max-age=86400");
  assert.equal(requests.length, 2);
  assert.equal((await get(path)).status, 200);
  downloads++;
  t.mock.timers.tick(86400_000);
  const changed = await get(path, { headers });
  assert.equal(changed.status, 200);
  assert.notEqual(changed.headers.get("ETag"), tag);
  assert.equal(changed.headers.get("X-Clojars-Downloads"), "43");
});

test("a conditional request cannot turn a missing project or an upstream error into a 304", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { get } = worker(missing);
  const init = { headers: { "If-None-Match": "*" } };
  const path = "/absent/project/status.svg";
  assert.equal((await get(path, init)).status, 404);
  t.mock.timers.tick(590_000);
  assert.equal((await get(path, init)).headers.get("Cache-Control"), "public, max-age=10");
  const failure = worker(() => new Response(null, { status: 500 }));
  assert.equal((await failure.get(path, init)).status, 502);
});

test("badge skips optional dependencies and the report resumes with the same manifest", async () => {
  const { get, requests } = worker(url => {
    if (url.endsWith("/deps.edn")) return new Response('{:deps {lib "2"} :aliases {:dev {:extra-deps {plugin "1"}}}}');
    if (url.includes("githubusercontent")) return missing();
    return xml("2");
  });
  assert.match(await (await get("/org/edn/status.svg")).text(), /up to date/);
  assert.equal(requests.length, 5);
  assert.equal(requests.filter(url => url.includes("plugin")).length, 0);
  const data = await (await get("/org/edn/status.json")).json<Report>();
  assert.equal(data.stats["out-of-date"], 1);
  assert.equal(requests.length, 7);
  await get("/org/edn/status.png");
  assert.equal(requests.length, 7);
});

test("Boot takes priority over deps.edn and common coordinates are reused across repositories", async () => {
  const { get, requests } = worker(url => {
    if (url.endsWith("project.clj")) return missing();
    if (url.endsWith("build.boot")) return new Response('(set-env! :dependencies [[shared/shared "0"]])');
    return xml("1");
  });
  for (const slug of ["a/b", "c/d"]) {
    const data = await (await get("/" + slug + "/status.json")).json<Report>();
    assert.equal(data.stats["out-of-date"], 1);
  }
  assert.equal(requests.length, 6);
  assert.ok(!requests.some(url => url.endsWith("deps.edn")));
});

test("downloads use both Clojars names, format counts and cache missing artifacts", async () => {
  for (const [count, output] of [
    [0, "0"], [9_999, "9999"], [10_000, "10K"], [10_999, "10K"], [100_999, "100K"],
    [999_999, "999K"], [1_000_000, "1M"], [1_999_999, "1M"], [8_012_345, "8M"],
    [999_999_999, "999M"], [1_000_000_000, "1B"], [1_999_999_999, "1B"],
    [999_999_999_999, "999B"], [1_000_000_000_000, "1T"], [1_000_000_000_001, "1T"], [null, "no"],
  ]) {
    const { get, requests } = worker(url =>
      url.endsWith("/artifacts/pkg") && count !== null ? Response.json({ downloads: count }) : missing());
    for (let i = 0; i < 2; i++) {
      const badge = await get("/org/pkg/downloads.svg");
      assert.equal(badge.headers.get("X-Clojars-Downloads"), count === null ? null : output);
      const svg = await badge.text();
      assert.ok(svg.includes(">" + output + "</text>"), `${count} downloads should display ${output}`);
      assert.ok(!svg.includes("PLACEHOLDER"));
    }
    assert.equal(requests.length, 2);
  }
});

test("missing repos are negatively cached and errors never become green badges", async () => {
  const { get, requests } = worker(missing);
  assert.equal((await get("/org/missing/status.svg")).status, 404);
  assert.equal((await get("/org/missing")).headers.get("Location"), "/");
  assert.equal(requests.length, 3);
  const failed = worker(() => new Response(null, { status: 429 }));
  const result = await failed.get("/org/failed/status.svg");
  assert.equal(result.status, 502);
  assert.equal(result.headers.get("Cache-Control"), "no-store");
  assert.equal(failed.entries.size, 0);
});

test("an expired report can cover an upstream outage", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let down = false;
  const { get } = worker(() => down ? new Response(null, { status: 503 }) : new Response('(defproject test "1")'));
  assert.equal((await get("/org/stale/status.json")).status, 200);
  down = true;
  t.mock.timers.tick(3600_000);
  assert.equal((await get("/org/stale/status.json")).status, 200);
  t.mock.timers.tick(24 * 3600_000);
  assert.equal((await get("/org/stale/status.json")).status, 502);
});

test("large cold projects stay within budget and resume without reporting partial totals", async () => {
  const deps = Array.from({ length: 103 }, (_, i) => `[batch${i} "1"]`).join(" ");
  const { get, calls, requests } = worker(url => url.endsWith("project.clj")
    ? new Response(`(defproject app "1" :dependencies [${deps}])`) : xml("2"));
  const first = await get("/org/large/status.json");
  assert.equal(first.status, 503);
  assert.ok(first.headers.has("Retry-After"));
  assert.ok(calls() <= 220);
  const result = await (await get("/org/large/status.json")).json<Report>();
  assert.equal(result.stats["out-of-date"], 103);
  assert.equal(requests.length, 207);
});

test("a red badge stops after the first outdated batch, without caching a partial report", async () => {
  const deps = Array.from({ length: 8 }, (_, i) => `[early${i} "1"]`).join(" ");
  const { get, requests } = worker(url => url.endsWith("project.clj")
    ? new Response(`(defproject app "1" :dependencies [${deps}])`) : xml("2"));
  assert.match(await (await get("/org/early/status.svg")).text(), /out of date/);
  assert.equal(requests.length, 7);
  const data = await (await get("/org/early/status.json")).json<Report>();
  assert.equal(data.stats["out-of-date"], 8);
  assert.equal(requests.length, 17);
});

test("large HTML reports request a bounded browser refresh, then finish", async () => {
  const deps = Array.from({ length: 101 }, (_, i) => `[browser${i} "1"]`).join(" ");
  const { get } = worker(url => url.endsWith("project.clj")
    ? new Response(`(defproject app "1" :dependencies [${deps}])`) : xml("1"));
  const first = await get("/org/browser");
  assert.equal(first.headers.get("Refresh"), "2; url=/org/browser?retry=1");
  const html = await get("/org/browser?retry=1");
  assert.equal(html.status, 200);
  assert.match(await html.text(), /browser100/);
});

test("a rendered badge cannot extend the lifetime of an older report", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let version = "1";
  const { get } = worker(url => url.endsWith("project.clj")
    ? new Response(`(defproject app "1" :dependencies [[aging "${version}"]])`) : xml("2"));
  const data = await (await get("/org/aging/status.json")).json<Report>();
  assert.equal(data.stats["out-of-date"], 1);
  t.mock.timers.tick(1700_000);
  assert.match(await (await get("/org/aging/status.svg")).text(), /out of date/);
  version = "2";
  t.mock.timers.tick(101_000);
  assert.match(await (await get("/org/aging/status.svg")).text(), /up to date/);
});

test("badges ignore excluded releases and full reports resume to resolve them", async () => {
  const { get, requests } = worker(url => {
    if (url.endsWith("/deps.edn")) return new Response(`{:deps {
      exclusion-held ^:antq/exclude {:mvn/version "1"}
      exclusion-current {:mvn/version "2"}}
      :aliases {:dev {:extra-deps {exclusion-extra ^{:antq/exclude true} {:mvn/version "1"}}}}}`);
    if (url.includes("githubusercontent")) return missing();
    return xml("2");
  });
  assert.match(await (await get("/org/excluded/status.svg")).text(), /up to date/);
  assert.equal(requests.filter(url => url.includes("exclusion-held") || url.includes("exclusion-extra")).length, 0);
  assert.equal(requests.length, 5);
  const data = await (await get("/org/excluded/status.json")).json<Report>();
  assert.equal(data.file, "deps.edn");
  assert.deepEqual(data.stats, {
    total: 3, excluded: 2, "up-to-date": 1, "out-of-date": 0, "is-up-to-date": true, "is-out-of-date": false,
  });
  assert.equal(data.dependencies.dependencies.find(dep => dep.name === "exclusion-held")?.["latest-version"], "2");
  assert.equal(data.profiles.profiles?.dev.dependencies[0]["latest-version"], "2");
  assert.equal(requests.length, 9);
  assert.match(await (await get("/org/excluded/status.svg?fresh=1")).text(), /up to date/);
  assert.equal(requests.length, 9);
});

test("all-excluded badges need no registry lookup and never cache incomplete reports", async () => {
  const { get, requests } = worker(url => url.endsWith("project.clj")
    ? new Response('(defproject app "1" :dependencies [^:antq/exclude [exclusion-only "1"]])') : xml("2"));
  assert.match(await (await get("/org/excluded-only/status.svg")).text(), /up to date/);
  assert.equal(requests.length, 1);
  const data = await (await get("/org/excluded-only/status.json")).json<Report>();
  assert.equal(data.stats.excluded, 1);
  assert.equal(data.stats["up-to-date"], 0);
  assert.equal(data.stats["out-of-date"], 0);
  assert.equal(data.dependencies.dependencies[0]["latest-version"], "2");
  assert.equal(requests.length, 3);
});

test("a known excluded upgrade cannot trigger an early red badge", async () => {
  const { get, requests } = worker(url => url.endsWith("project.clj")
    ? new Response('(defproject app "1" :dependencies [^:antq/exclude [exclusion-known "1"] [exclusion-known "2"]])') : xml("2"));
  await get("/org/exclusion-seed/status.json");
  assert.match(await (await get("/org/exclusion-known/status.svg")).text(), /up to date/);
  assert.equal(requests.length, 4);
});

test("old full and partial report caches cannot bypass exclusion parsing", async () => {
  const { get, entries, requests } = worker(url => url.endsWith("project.clj")
    ? new Response('(defproject app "1" :dependencies [^:antq/exclude [exclusion-migration "1"]])') : xml("2"));
  for (const [key, body] of [
    ["report/org/migrated", { checked: Date.now(), result: { stale: true } }],
    ["partial/report/org/migrated", { project: { dependencies: [{ name: "stale", version: "1" }] }, done: [], started: Date.now() }],
  ] as const) {
    entries.set(origin + "/_versions/v1/" + key, { body: Response.json(body), expires: Date.now() + 3600_000 });
  }
  const data = await (await get("/org/migrated/status.json")).json<Report>();
  assert.equal(data.file, "project.clj");
  assert.equal(data.stats.excluded, 1);
  assert.equal(data.dependencies.dependencies[0].name, "exclusion-migration");
  assert.equal(requests.length, 3);
});

test("partial badge status covers SVG and PNG outages without becoming a full report", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let down = false;
  const { get, requests } = worker(url => down ? new Response(null, { status: 503 }) : url.endsWith("project.clj")
    ? new Response('(defproject app "1" :dependencies [[stale-partial "1"]] :plugins [[stale-plugin "1"]])') : xml("2"));
  assert.match(await (await get("/stale/partial/status.svg")).text(), /out of date/);
  const checked = Date.now();
  t.mock.timers.tick(1801_000);
  down = true;
  const first = await get("/stale/partial/status.png");
  assert.equal(first.status, 200);
  assert.equal(first.headers.get("X-Versions-Cache"), "STALE");
  assert.equal(first.headers.get("Cache-Control"), "public, max-age=60");
  assert.equal(first.headers.get("X-Versions-Stale-Until"), null);
  const calls = requests.length;
  t.mock.timers.tick(20_000);
  const hit = await get("/stale/partial/status.png");
  assert.equal(hit.headers.get("X-Versions-Cache"), "STALE");
  assert.equal(hit.headers.get("Cache-Control"), "public, max-age=40");
  assert.equal(requests.length, calls);
  assert.equal((await get("/stale/partial/status.json")).status, 502);
  t.mock.timers.tick(41_000);
  assert.equal((await get("/stale/partial/status.png")).headers.get("X-Versions-Cache"), "STALE");
  assert.ok(requests.length > calls);
  t.mock.timers.tick(checked + 24 * 3600_000 - Date.now());
  assert.equal((await get("/stale/partial/status.svg")).status, 502);
});

test("an early red badge survives registry errors only until the original 24-hour deadline", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let down = false;
  const deps = Array.from({ length: 5 }, (_, i) => `[red-deadline${i} "1"]`).join(" ");
  const { get } = worker(url => {
    if (url.endsWith("project.clj")) return new Response(`(defproject app "1" :dependencies [${deps}])`);
    return down ? new Response(null, { status: 503 }) : xml("2");
  });
  const path = "/stale/deadline/status.svg";
  const fresh = await (await get(path)).text();
  assert.match(fresh, /out of date/);
  down = true;
  t.mock.timers.tick(24 * 3600_000 - 5_000);
  const metrics = new Measurements();
  const stale = await get(path, undefined, metrics);
  assert.equal(await stale.text(), fresh);
  assert.equal(stale.headers.get("Cache-Control"), "public, max-age=5");
  assert.equal(metrics.stale, 1);
  assert.equal(metrics.upstreamFailures["repo.clojars.org"].server, 3);
  t.mock.timers.tick(5_000);
  assert.equal((await get(path)).status, 502);
});

test("the newest badge success wins over an older complete report on fallback", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let phase = 0;
  const { get } = worker(url => phase === 2 ? new Response(null, { status: 503 }) : url.endsWith("project.clj")
    ? new Response(`(defproject app "1" :dependencies [[newest-stale "${phase === 0 ? "2" : "1"}"]] :plugins [[newest-plugin "1"]])`) : xml("2"));
  assert.equal((await (await get("/stale/newest/status.json")).json<Report>()).dependencies.stats["out-of-date"], 0);
  phase = 1;
  t.mock.timers.tick(1801_000);
  assert.match(await (await get("/stale/newest/status.svg")).text(), /out of date/);
  phase = 2;
  t.mock.timers.tick(1801_000);
  assert.deepEqual(Buffer.from(await (await get("/stale/newest/status.png")).arrayBuffer()), readFileSync("public/images/out-of-date.png"));
  const svg = await get("/stale/newest/status.svg");
  assert.match(await svg.text(), /out of date/);
  assert.equal(svg.headers.get("X-Versions-Cache"), "STALE");
});

test("authoritative missing results suppress older badge fallbacks beyond negative freshness", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let phase = 0;
  const { get } = worker(url => phase === 2 ? new Response(null, { status: 503 }) : phase === 1 ? missing() : url.endsWith("project.clj")
    ? new Response('(defproject app "1" :dependencies [[missing-tombstone "1"]] :plugins [[missing-plugin "1"]])') : xml("2"));
  assert.equal((await get("/stale/deleted/status.svg")).status, 200);
  phase = 1;
  t.mock.timers.tick(1801_000);
  assert.equal((await get("/stale/deleted/status.png")).status, 404);
  phase = 2;
  assert.equal((await get("/stale/deleted/status.svg")).status, 404);
  t.mock.timers.tick(601_000);
  assert.equal((await get("/stale/deleted/status.svg")).status, 502);
});

test("downloads retain successful counts through outages but honor missing artifacts and hard expiry", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let phase = 0;
  const { get } = worker(() => phase === 1 ? new Response("invalid") : phase === 2 ? missing() : Response.json({ downloads: 12345 }));
  assert.equal((await get("/stale/downloads/downloads.svg")).headers.get("X-Clojars-Downloads"), "12K");
  phase = 1;
  t.mock.timers.tick(24 * 3600_000 + 1000);
  const stale = await get("/stale/downloads/downloads.svg");
  assert.equal(stale.headers.get("X-Versions-Cache"), "STALE");
  assert.equal(stale.headers.get("X-Clojars-Downloads"), "12K");
  t.mock.timers.tick(24 * 3600_000 - 6000);
  const last = await get("/stale/downloads/downloads.svg", {
    headers: { "If-None-Match": stale.headers.get("ETag")! },
  });
  assert.equal(last.status, 304);
  assert.equal(last.headers.get("X-Versions-Cache"), "STALE");
  assert.equal(last.headers.get("Cache-Control"), "public, max-age=5");
  t.mock.timers.tick(5000);
  assert.equal((await get("/stale/downloads/downloads.svg")).status, 502);
  phase = 0;
  await get("/stale/downloads/downloads.svg");
  phase = 2;
  t.mock.timers.tick(24 * 3600_000 + 1000);
  const gone = await get("/stale/downloads/downloads.svg");
  assert.equal(gone.headers.get("X-Clojars-Downloads"), null);
  assert.match(await gone.text(), />no<\/text>/);
  phase = 1;
  t.mock.timers.tick(3601_000);
  assert.equal((await get("/stale/downloads/downloads.svg")).status, 502);
});

function kv(values = new Map<string, unknown>(), fail = false) {
  const gets: string[][] = [], puts: { key: string; value: string; ttl: number }[] = [];
  const namespace = {
    async get(keys: string[]) {
      gets.push(keys);
      if (fail) throw new Error("KV unavailable");
      return new Map(keys.map(key => [key, values.get(key) ?? null]));
    },
    async put(key, value, options) {
      puts.push({ key, value, ttl: options.expirationTtl });
      if (fail) throw new Error("KV unavailable");
    },
  } satisfies Releases;
  return { namespace, gets, puts };
}

test("release KV bulk reads deduplicate cold paths and reuse valid positive and null values behind the isolate", async () => {
  const store = kv(new Map([
    ["release/v1/kv-positive/kv-positive", { version: "2", until: Date.now() + 3600_000 }],
    ["release/v1/kv-null/kv-null", { version: null, until: Date.now() + 1800_000 }],
  ]));
  const { get, requests } = worker(() => new Response('(defproject app "1" :dependencies [[kv-positive "1"] [kv-positive "1"] [kv-null "1"]])'), store.namespace);
  const metrics = new Measurements();
  const report = await (await get("/kv/first/status.json", undefined, metrics)).json<Report>();
  assert.equal(report.stats["out-of-date"], 2);
  assert.deepEqual(store.gets, [["release/v1/kv-positive/kv-positive", "release/v1/kv-null/kv-null"]]);
  assert.equal(metrics.kvHits, 2);
  assert.equal(metrics.registryFetches, 0);
  assert.equal(requests.length, 1);
  await get("/kv/second/status.json");
  assert.equal(store.gets.length, 1);
});

test("expired or invalid KV values trigger a registry check and a new expiry", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const store = kv(new Map<string, unknown>([
    ["release/v1/kv-expired/kv-expired", { version: "99", until: Date.now() - 1 }],
    ["release/v1/kv-invalid/kv-invalid", { version: 99, until: Date.now() + 10000 }],
    ["release/v1/kv-future/kv-future", { version: null, until: Date.now() + 6 * 3600_000 }],
  ]));
  const { get } = worker(url => url.endsWith("project.clj")
    ? new Response('(defproject app "1" :dependencies [[kv-expired "1"] [kv-invalid "1"] [kv-future "1"]])')
    : url.includes("kv-future") ? missing() : xml("2"), store.namespace);
  const metrics = new Measurements();
  assert.equal((await get("/kv/expiry/status.json", undefined, metrics)).status, 200);
  assert.equal(metrics.kvMisses, 3);
  assert.equal(metrics.registryFetches, 6);
  assert.deepEqual(store.puts.map(p => p.ttl).sort((a, b) => a - b), [3600, 21600, 21600]);
  for (const put of store.puts) {
    const value = JSON.parse(put.value);
    assert.equal(value.until, Date.now() + put.ttl * 1000);
  }
});

test("KV failure falls through to source and asynchronous writes report only a bounded warning", async t => {
  const warnings: unknown[] = [];
  t.mock.method(console, "warn", (value: unknown) => warnings.push(value));
  const store = kv(new Map(), true);
  const { get } = worker(url => url.endsWith("project.clj")
    ? new Response('(defproject app "1" :dependencies [[kv-failed "1"]])') : xml("2"), store.namespace);
  const metrics = new Measurements();
  assert.equal((await get("/kv/failure/status.json", undefined, metrics)).status, 200);
  assert.equal(metrics.kvErrors, 1);
  assert.equal(metrics.registryFetches, 2);
  assert.deepEqual(warnings, [{ event: "versions_cache_write_failed", cache: "releases" }]);
});

test("KV bulk work stays at 100 coordinates and source work at three coordinates per batch", async () => {
  const store = kv();
  let active = 0, maxActive = 0;
  const deps = Array.from({ length: 103 }, (_, i) => `[kv-budget${i} "1"]`).join(" ");
  const { get, calls } = worker(async url => {
    if (url.endsWith("project.clj")) return new Response(`(defproject app "1" :dependencies [${deps}])`);
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return xml("2");
  }, store.namespace);
  assert.equal((await get("/kv/budget/status.json")).status, 503);
  assert.equal(store.gets[0].length, 100);
  assert.equal(store.puts.length, 100);
  assert.ok(calls() + store.puts.length + store.gets.length <= 320);
  assert.equal(maxActive, 6);
  assert.equal((await get("/kv/budget/status.json")).status, 200);
  assert.equal(store.gets[1].length, 3);
});

test("oversized release KV keys are skipped without losing source checks", async () => {
  const store = kv();
  const name = "oversize" + "x".repeat(260);
  const { get } = worker(url => url.endsWith("project.clj")
    ? new Response(`(defproject app "1" :dependencies [[${name} "1"]])`) : xml("2"), store.namespace);
  assert.equal((await get("/kv/oversize/status.json")).status, 200);
  assert.equal(store.gets.length, 0);
  assert.equal(store.puts.length, 0);
});

test("request measurements count failures from both registries without leaking paths", async () => {
  const { get } = worker(url => url.endsWith("project.clj")
    ? new Response('(defproject app "1" :dependencies [[measured-failure "1"]])')
    : url.includes("repo.clojars.org") ? new Response(null, { status: 429 }) : Promise.reject(new DOMException("secret URL", "TimeoutError")));
  const metrics = new Measurements();
  assert.equal((await get("/private/project/status.svg", undefined, metrics)).status, 502);
  assert.equal(metrics.registryFetches, 2);
  assert.deepEqual(metrics.upstreamFailures, {
    "repo.clojars.org": { rate_limit: 1 }, "maven-central.storage-download.googleapis.com": { timeout: 1 },
  });
  assert.equal(metrics.route, "status.svg");
  assert.equal(metrics.status, 502);
  assert.ok(!JSON.stringify(metrics).includes("private"));
  assert.ok(!JSON.stringify(metrics).includes("secret"));
});

test("invalid registry payloads are measured and errors never enter release KV", async () => {
  const store = kv();
  const { get } = worker(url => url.endsWith("project.clj")
    ? new Response('(defproject app "1" :dependencies [[kv-bad-payload "1"]])') : new Response("invalid XML"), store.namespace);
  const metrics = new Measurements();
  assert.equal((await get("/kv/invalid/status.svg", undefined, metrics)).status, 502);
  assert.deepEqual(metrics.upstreamFailures, {
    "repo.clojars.org": { invalid: 1 }, "maven-central.storage-download.googleapis.com": { invalid: 1 },
  });
  assert.equal(store.puts.length, 0);
});

test("only the Worker boundary emits one structured summary", async t => {
  const logs: unknown[] = [];
  t.mock.method(console, "log", (value: unknown) => logs.push(value));
  const { get, env } = worker(missing);
  await get("/logs/missing/status.svg");
  assert.equal(logs.length, 0);
  const original = Object.getOwnPropertyDescriptor(globalThis, "caches");
  Object.defineProperty(globalThis, "caches", { configurable: true, value: { default: {} } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "caches", original);
    else Reflect.deleteProperty(globalThis, "caches");
  });
  const workerHandler = createWorker(assets);
  const request = new Request(origin + "/") as Parameters<typeof workerHandler.fetch>[0];
  await workerHandler.fetch(request, { ...env, ASSETS: { async fetch() { return new Response("home"); } } }, {
    waitUntil() {},
  } as unknown as ExecutionContext);
  assert.equal(logs.length, 1);
  assert.equal(Object.getPrototypeOf(logs[0]), Object.prototype);
  assert.equal((logs[0] as Measurements).route, "home");
  assert.equal((logs[0] as Measurements).status, 200);
});

test("pending work serves only existing complete fallback and records partial resume", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let large = false;
  const deps = Array.from({ length: 101 }, (_, i) => `[pending-stale${i} "1"]`).join(" ");
  const { get } = worker(url => url.endsWith("project.clj")
    ? new Response(`(defproject app "1" :dependencies [${large ? deps : ""}])`) : xml("1"));
  assert.equal((await get("/stale/pending/status.json")).status, 200);
  large = true;
  t.mock.timers.tick(1801_000);
  const firstMetrics = new Measurements();
  const stale = await get("/stale/pending/status.json", undefined, firstMetrics);
  assert.equal(stale.headers.get("X-Versions-Cache"), "STALE");
  assert.equal((await stale.json<Report>()).stats.total, 0);
  assert.equal(firstMetrics.pending, 1);
  assert.equal(firstMetrics.partialSaved, 1);
  assert.equal(firstMetrics.stale, 1);
  const hitMetrics = new Measurements();
  const hit = await get("/stale/pending/status.json", undefined, hitMetrics);
  assert.equal(hit.headers.get("X-Versions-Cache"), "STALE");
  assert.equal(hitMetrics.rendered, "stale");
  assert.equal(hitMetrics.stale, 1);
  t.mock.timers.tick(61_000);
  const resumeMetrics = new Measurements();
  const resumed = await get("/stale/pending/status.json", undefined, resumeMetrics);
  assert.equal((await resumed.json<Report>()).stats.total, 101);
  assert.equal(resumeMetrics.partialResumed, 1);
  assert.equal(resumeMetrics.pending, 0);
});

test("cold pending badges never become green and retry after partial progress", async () => {
  const deps = Array.from({ length: 101 }, (_, i) => `[pending-cold${i} "1"]`).join(" ");
  const { get } = worker(url => url.endsWith("project.clj")
    ? new Response(`(defproject app "1" :dependencies [${deps}])`) : xml("1"));
  const metrics = new Measurements();
  const pending = await get("/cold/pending/status.svg", undefined, metrics);
  assert.equal(pending.status, 503);
  assert.equal(pending.headers.get("X-Versions-Cache"), null);
  assert.equal(pending.headers.get("Cache-Control"), "no-store");
  assert.equal(pending.headers.get("Retry-After"), "2");
  assert.equal(metrics.pending, 1);
  assert.equal(metrics.stale, 0);
  assert.match(await (await get("/cold/pending/status.svg")).text(), /up to date/);
});

test("KV positive and null values expire in the isolate and are never extended on reads", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const store = kv(new Map([
    ["release/v1/kv-hard-positive/kv-hard-positive", { version: "2", until: Date.now() + 6 * 3600_000 }],
    ["release/v1/kv-hard-null/kv-hard-null", { version: null, until: Date.now() + 3600_000 }],
  ]));
  const { get, requests } = worker(url => url.endsWith("project.clj")
    ? new Response('(defproject app "1" :dependencies [[kv-hard-positive "1"] [kv-hard-null "1"]])') : xml("3"), store.namespace);
  await get("/kv/hard-first/status.json");
  assert.equal(requests.length, 1);
  t.mock.timers.tick(3600_000);
  const second = new Measurements();
  await get("/kv/hard-second/status.json", undefined, second);
  assert.equal(second.registryFetches, 2);
  assert.equal(second.kvMisses, 1);
  t.mock.timers.tick(5 * 3600_000);
  const third = new Measurements();
  await get("/kv/hard-third/status.json", undefined, third);
  assert.equal(third.registryFetches, 2);
  assert.equal(third.kvMisses, 1);
});

test("an upstream failure is not cached by isolate or KV and a later attempt can succeed", async () => {
  let down = true;
  const store = kv();
  const { get } = worker(url => url.endsWith("project.clj")
    ? new Response('(defproject app "1" :dependencies [[kv-error-retry "1"]])')
    : down ? new Response(null, { status: 503 }) : xml("2"), store.namespace);
  const failed = new Measurements();
  assert.equal((await get("/kv/retry/status.svg", undefined, failed)).status, 502);
  assert.deepEqual(failed.upstreamFailures, {
    "repo.clojars.org": { server: 1 }, "maven-central.storage-download.googleapis.com": { server: 1 },
  });
  assert.equal(store.puts.length, 0);
  down = false;
  const success = new Measurements();
  assert.match(await (await get("/kv/retry/status.svg", undefined, success)).text(), /out of date/);
  assert.equal(success.registryFetches, 2);
  assert.equal(store.puts.length, 1);
});

test("KV red status preserves early exit and full reports resume without partial totals", async () => {
  const deps = Array.from({ length: 8 }, (_, i) => `[kv-early${i} "1"]`).join(" ");
  const store = kv(new Map([["release/v1/kv-early0/kv-early0", { version: "2", until: Date.now() + 3600_000 }]]));
  const { get, requests } = worker(url => url.endsWith("project.clj")
    ? new Response(`(defproject app "1" :dependencies [${deps}])`) : xml("2"), store.namespace);
  assert.match(await (await get("/kv/early/status.svg")).text(), /out of date/);
  assert.equal(requests.length, 1);
  const data = await (await get("/kv/early/status.json")).json<Report>();
  assert.equal(data.stats["out-of-date"], 8);
  assert.equal(requests.length, 15);
});
