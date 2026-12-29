import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseManifest, type FileName } from "../src/manifest.ts";
import { coordinate, report } from "../src/report.ts";
import { home, projectPage } from "../src/views.ts";

function page(file: FileName, source: string, newer: string[] = []) {
  const manifest = parseManifest(file, source, "pkg")!;
  const versions = new Map(newer.map(name => [coordinate(name)!, "2"]));
  return projectPage(report("Org", "pkg", manifest, versions));
}

test("the homepage and reports version each asset by its own contents", () => {
  const css = hash("sha256", readFileSync("public/app.css")).slice(0, 16);
  const js = hash("sha256", readFileSync("public/report.js")).slice(0, 16);
  const html = page("deps.edn", "{:deps {}}");
  assert.ok(home().includes(`href="/app.css?v=${css}"`));
  assert.ok(html.includes(`href="/app.css?v=${css}"`));
  assert.ok(html.includes(`src="/report.js?v=${js}"`));
  assert.doesNotMatch(home(), /report\.js/);
});

test("the homepage searches GitHub and shows a dependency badge for every example report", () => {
  const html = home();
  assert.match(html, /method="post" action="\/find"/);
  assert.match(html, /name="repo-url"/);
  const examples = [...html.matchAll(/<a href="(\/[\w.-]+\/[\w.-]+)">([\s\S]*?)<\/a>/g)];
  assert.equal(examples.length, 8);
  assert.equal(new Set(examples.map(([, path]) => path)).size, 8);
  for (const [, path, contents] of examples) {
    assert.ok(contents.includes(`src="${path}/status.svg"`), path);
    assert.match(contents, /<img [^>]*alt="[^"]+"/);
  }
  assert.match(html, /Brought to you by <a href="https:\/\/www.deps.co\/">Deps - Private Hosted Maven Repositories<\/a>\./);
});

test("project.clj groups dependencies, named profiles and plugins within each status", () => {
  const html = page("project.clj", `(defproject pkg "0.1"
    :dependencies [[runtime "1"]]
    :plugins [[lint "1"]]
    :profiles {:dev {:dependencies [[test "1"] [tools "1"]]}})`, ["tools"]);
  assert.match(html, /1 update available[\s\S]*:dev[\s\S]*tools[\s\S]*3 up to date/);
  assert.match(html, /3 up to date[\s\S]*:dependencies[\s\S]*runtime[\s\S]*:dev[\s\S]*test[\s\S]*:plugins[\s\S]*lint/);
  assert.match(html, /Copy new version/);
  assert.doesNotMatch(html, /[0-9] excluded|Check another repo|Copy new entry/);
});

test("deps.edn separates exclusions while keeping version differences and copyable versions", () => {
  const html = page("deps.edn", `{:deps {a/a {:mvn/version "1"}}
    :aliases {:test {:extra-deps {b/b ^:antq/exclude {:mvn/version "1"}
                                  c/c {:mvn/version "1"}}}}}`, ["b/b", "c/c"]);
  assert.match(html, /1 update available[\s\S]*:test[\s\S]*c\/c[\s\S]*1 excluded/);
  assert.match(html, /1 excluded[\s\S]*:test[\s\S]*b\/b[\s\S]*<code>1<\/code>[\s\S]*<code class="latest">2<\/code>/);
  assert.deepEqual([...html.matchAll(/data-copy="([^"]*)"/g)].map(m => m[1]), ["2", "2"]);
  assert.match(html, /1 up to date[\s\S]*:deps[\s\S]*a\/a/);
  assert.doesNotMatch(html, /:dependencies|:plugins|downloads\.png/);
  for (const file of ["status.svg", "status.png", "downloads.svg"]) {
    assert.ok(html.includes("https://versions.deps.co/Org/pkg/" + file));
  }
});

test("an exclusion without a newer release stays neutral and has no copy action", () => {
  const html = page("deps.edn", '{:deps {lib/lib ^:antq/exclude {:mvn/version "2"}}}');
  assert.match(html, /1 excluded[\s\S]*lib\/lib[\s\S]*<code>2<\/code>/);
  assert.doesNotMatch(html, /up to date|update available|Copy new version/);
});

test("Boot and empty reports keep the manifest link and handle zero counts", () => {
  const html = page("build.boot", "(set-env! :dependencies [])");
  assert.match(html, /href="https:\/\/github.com\/Org\/pkg\/blob\/HEAD\/build.boot"/);
  assert.match(html, /:dependencies/);
  assert.match(html, /No direct dependencies/);
  assert.doesNotMatch(html, /Copy new version|0 updates available/);
});
