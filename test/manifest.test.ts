import test from "node:test";
import assert from "node:assert/strict";
import { parseManifest } from "../src/manifest.ts";
import { coordinate, latestRelease, report } from "../src/report.ts";

test("Leiningen reads literal dependencies, metadata, exclusions, plugins and profiles", () => {
  const result = parseManifest("project.clj", `
    (def driver-version "2.1.8")
    #_(defproject ignored "0")
    (defproject foo/bar "0.5.1-SNAPSHOT"
      :description "A \\"quoted\\" string"
      :dependencies ^:replace [[org.clojure/clojure "1"] [org.clojure/clojurescript "2"]
                              [foo/db ~driver-version :exclusions [abc]] ; comment
                              #_[disabled "1"] [http "3"]]
      :plugins [[lint "4"]]
      :profiles {:1.8 {:dependencies [[ignored "1"]]}
                 :dev {:dependencies [[test "1"]] :plugins [[check "2"]]}}
      :foo #(throw "MUST NOT BE EVALUATED"))`, "bar");
  assert.deepEqual(result, {
    name: "foo/bar", version: "0.5.1-SNAPSHOT", description: 'A "quoted" string',
    dependencies: [{ name: "foo/db", version: "2.1.8" }, { name: "http", version: "3" }],
    plugins: [{ name: "lint", version: "4" }],
    profiles: [["dev", [{ name: "test", version: "1" }, { name: "check", version: "2" }]]],
  });
});

test("Boot accepts quoted and bare vectors after other forms", () => {
  for (const quote of ["'", ""]) {
    const source = `(println "hello") (set-env! :dependencies ${quote}[[adzerk-oss/boot-cljs "1.7.48-6"]])`;
    assert.deepEqual(parseManifest("build.boot", source, "foo")?.dependencies,
      [{ name: "adzerk-oss/boot-cljs", version: "1.7.48-6" }]);
  }
});

test("reader evaluation and malformed manifests are rejected", () => {
  for (const file of ["project.clj", "build.boot", "deps.edn"] as const) {
    assert.equal(parseManifest(file, '#=(java.lang.System/exit 5) (defproject ignored "1")', "foo"), null);
  }
  assert.equal(parseManifest("deps.edn", "{:deps {", "foo"), null);
});

test("deps.edn sorts Maven and string coordinates and merges aliases with the right precedence", () => {
  const result = parseManifest("deps.edn", `{:deps {z/z "1" a/a {:mvn/version "2"}
    local/dev {:local/root "../dev"} git/foo {:git/sha "abc"}}
    :aliases {:release {:replace-deps {x/x "4"} :extra-deps {ignored "1"}}
              :dev {:extra-deps {d/d "1" e/e "2"} :override-deps {d/d {:mvn/version "3"}}}
              :empty {:jvm-opts ["-Xmx1g"]}}}`, "app");
  assert.deepEqual(result?.dependencies, [{ name: "a/a", version: "2" }, { name: "z/z", version: "1" }]);
  assert.deepEqual(result?.profiles, [
    ["dev", [{ name: "d/d", version: "3" }, { name: "e/e", version: "2" }]],
    ["release", [{ name: "x/x", version: "4" }]],
  ]);
});

test("stable versions compare numerically across registries and never recommend a downgrade", () => {
  assert.equal(coordinate("foo"), "foo/foo");
  assert.equal(coordinate("org.clojure/tools.reader"), "org/clojure/tools.reader");
  assert.equal(coordinate("../bad"), null);
  const version = latestRelease([
    "<metadata><version>1.9</version><version>2.0-SNAPSHOT</version></metadata>",
    "<metadata><version>1.10</version><version>1.2</version><version>2.0-RC1</version></metadata>",
  ]);
  assert.equal(version, "1.10");
  const manifest = parseManifest("project.clj", `(defproject app "1"
    :dependencies [[foo "1.10-RC1"] [foo "1.10.0"] [foo "2.0-beta"] [foo "1.9"]])`, "app")!;
  const result = report("org", "app", manifest, new Map([["foo/foo", version]]));
  assert.deepEqual(result.dependencies.dependencies.map(d => d["latest-version"]), ["1.10", "1.10.0", "2.0-beta", "1.10"]);
  assert.equal(result.stats["out-of-date"], 2);
});
