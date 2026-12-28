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
    file: "project.clj", name: "foo/bar", version: "0.5.1-SNAPSHOT", description: 'A "quoted" string',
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

test("deps.edn exclusion metadata belongs to its coordinate across root and alias scopes", () => {
  const result = parseManifest("deps.edn", `{:deps {
    org.apache.derby/derby ^:antq/exclude {:mvn/version "10.15.2.0"}
    ^:antq/exclude on-symbol {:mvn/version "1"}
    explicit ^{:antq/exclude true} {:mvn/version "1"}
    kept ^{:antq/exclude false} {:mvn/version "1"}
    text {:mvn/version "1" :note "^:antq/exclude"}
    after-discard #_^:antq/exclude {:mvn/version "99"} {:mvn/version "1"}
    ; ^:antq/exclude
    after-comment {:mvn/version "1"}}
    :aliases {:dev {:extra-deps {^:antq/exclude unpinned {:mvn/version "1"} extra ^:antq/exclude {:mvn/version "1"}}
                    :override-deps {unpinned {:mvn/version "3"} override ^{:antq/exclude true} {:mvn/version "2"}}}
              :release {:replace-deps {replacement ^:antq/exclude {:mvn/version "3"}}}}}`, "app")!;
  assert.equal(result.file, "deps.edn");
  assert.deepEqual(result.dependencies, [
    { name: "after-comment", version: "1" }, { name: "after-discard", version: "1" },
    { name: "explicit", version: "1", excluded: true }, { name: "kept", version: "1" },
    { name: "on-symbol", version: "1", excluded: true },
    { name: "org.apache.derby/derby", version: "10.15.2.0", excluded: true },
    { name: "text", version: "1" },
  ]);
  assert.deepEqual(result.profiles, [
    ["dev", [{ name: "extra", version: "1", excluded: true }, { name: "override", version: "2", excluded: true },
      { name: "unpinned", version: "3" }]],
    ["release", [{ name: "replacement", version: "3", excluded: true }]],
  ]);
});

test("Leiningen and Boot exclusion metadata stays on dependencies, plugins and profile entries", () => {
  const result = parseManifest("project.clj", `(defproject app "1"
    :dependencies ^:antq/exclude [^:antq/exclude [held "1"] [active "1"]
      ^{:antq/exclude true} [explicit "1"] ^{:antq/exclude false} [kept "1"]
      #_^:antq/exclude [discarded "1"] [after-discard "1"]]
    :plugins [^:antq/exclude [plugin "1"]]
    :profiles {:dev {:dependencies [^:antq/exclude [dev "1"]]
                     :plugins [^{:antq/exclude true} [dev-plugin "1"]]}})`, "app")!;
  assert.deepEqual(result.dependencies, [
    { name: "held", version: "1", excluded: true }, { name: "active", version: "1" },
    { name: "explicit", version: "1", excluded: true }, { name: "kept", version: "1" },
    { name: "after-discard", version: "1" },
  ]);
  assert.deepEqual(result.plugins, [{ name: "plugin", version: "1", excluded: true }]);
  assert.deepEqual(result.profiles, [["dev", [
    { name: "dev", version: "1", excluded: true }, { name: "dev-plugin", version: "1", excluded: true },
  ]]]);
  const boot = parseManifest("build.boot", `(set-env! :dependencies
    '[^:antq/exclude [boot-held "1"] [boot-active "1"] ^{:antq/exclude true} [boot-explicit "1"]])`, "app")!;
  assert.equal(boot.file, "build.boot");
  assert.deepEqual(boot.dependencies, [
    { name: "boot-held", version: "1", excluded: true }, { name: "boot-active", version: "1" },
    { name: "boot-explicit", version: "1", excluded: true },
  ]);
});

test("excluded entries retain newer releases and contribute only to excluded totals", () => {
  const manifest = parseManifest("project.clj", `(defproject app "1"
    :dependencies [^:antq/exclude [held "1"] [active "1"] [current "2"]]
    :plugins [^{:antq/exclude true} [plugin "1"]]
    :profiles {:dev {:dependencies [^:antq/exclude [dev "1"] [dev-current "2"]]}})`, "app")!;
  const versions = new Map(["held", "active", "current", "plugin", "dev", "dev-current"].map(name => [name + "/" + name, "2"]));
  const result = report("org", "app", manifest, versions);
  assert.equal(result.file, "project.clj");
  assert.deepEqual(result.stats, {
    total: 6, excluded: 3, "up-to-date": 2, "out-of-date": 1, "is-up-to-date": false, "is-out-of-date": true,
  });
  assert.deepEqual(result.dependencies.stats, {
    total: 3, excluded: 1, "up-to-date": 1, "out-of-date": 1, "is-up-to-date": false, "is-out-of-date": true,
  });
  assert.deepEqual(result.plugins.stats, {
    total: 1, excluded: 1, "up-to-date": 0, "out-of-date": 0, "is-up-to-date": true, "is-out-of-date": false,
  });
  assert.deepEqual(result.profiles.stats, {
    total: 2, excluded: 1, "up-to-date": 1, "out-of-date": 0, "is-up-to-date": true, "is-out-of-date": false,
  });
  assert.deepEqual(result.dependencies.dependencies[0], {
    name: "held", version: "1", excluded: true, "latest-version": "2", "is-up-to-date": false, "is-out-of-date": false,
  });
  assert.deepEqual(result.plugins.plugins[0], {
    name: "plugin", version: "1", excluded: true, "latest-version": "2", "is-up-to-date": false, "is-out-of-date": false,
  });
});
