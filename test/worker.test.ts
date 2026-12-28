import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import test from "node:test";
import { EdgeCache } from "../src/cache.ts";
import { handle } from "../src/index.ts";
import type { Report } from "../src/report.ts";
import { home } from "../src/views.ts";

const origin = "https://versions.deps.co";
const missing = () => new Response(null, { status: 404 });
const xml = (v: string) => new Response(`<metadata><version>${v}</version></metadata>`);

function worker(upstream: (url: string) => Response) {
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
  const env = { VERSION: { id: "test" }, ASSETS: { async fetch(input: RequestInfo | URL) {
    const url = new URL(String(input));
    return new Response(readFileSync("public" + url.pathname));
  } } };
  async function get(path: string, init?: RequestInit) {
    const request = new Request(origin + path, init);
    const result = await handle(request, env, cache, async (url, options) => {
      requests.push(url);
      assert.equal(options.redirect, "manual");
      assert.equal(options.cf?.cacheEverything, true);
      return upstream(url);
    });
    await Promise.all(writes);
    return result;
  }
  return { get, requests, entries, calls: () => cacheCalls + requests.length };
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
