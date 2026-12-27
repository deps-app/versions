import type { SyntaxNode } from "@lezer/common";
import { parser } from "@nextjournal/lezer-clojure";

export const files = ["project.clj", "build.boot", "deps.edn"] as const;
export type FileName = typeof files[number];
export type Dependency = { name: string; version: string };
export type Manifest = {
  name: string;
  version: string | null;
  description: string | null;
  dependencies: Dependency[];
  plugins: Dependency[];
  profiles: [string, Dependency[]][];
};

type Node = SyntaxNode | undefined;
type Fields = Map<string, SyntaxNode>;

// Only traverse literal data. Never interpret reader tags or run project code.
function children(node: Node): SyntaxNode[] {
  const result: SyntaxNode[] = [];
  for (let child = node?.firstChild; child; child = child.nextSibling) {
    if (["(", ")", "[", "]", "{", "}", "Discard", "LineComment"].includes(child.name)) continue;
    let value = child;
    while (["Meta", "Quote", "SyntaxQuote"].includes(value.name) && value.lastChild) {
      value = value.lastChild;
    }
    result.push(value);
  }
  return result;
}

export function parseManifest(file: FileName, source: string, repo: string): Manifest | null {
  const tree = parser.parse(source);
  let invalid = false;
  tree.iterate({ enter(node) {
    if (node.type.isError || (node.name === "ReaderTag" && source.startsWith("#=", node.from))) {
      invalid = true;
    }
  } });
  if (invalid) return null;

  const text = (node: Node) => node ? source.slice(node.from, node.to) : "";
  const definitions = new Map<string, string>();
  function literal(node: Node): string | null {
    if (node?.name === "Unquote") return definitions.get(text(node.lastChild ?? undefined)) ?? null;
    if (node?.name !== "String") return null;
    return text(node).slice(1, -1).replace(/\\(["\\nrt])/g, (_, c: string) =>
      ({ n: "\n", r: "\r", t: "\t" }[c] ?? c));
  }
  function fields(nodes: SyntaxNode[]): Fields {
    const result: Fields = new Map();
    for (let i = 0; i + 1 < nodes.length; i += 2) {
      // Lezer splits :1.11 into a colon and a number. Keep the next key aligned.
      let key = text(nodes[i]);
      if (key === ":") {
        while (nodes[i + 1]?.from === nodes[i].to && ["Number", "Symbol"].includes(nodes[i + 1].name)) {
          key += text(nodes[++i]);
        }
      }
      if (nodes[i + 1]) result.set(key.replace(/^:/, ""), nodes[i + 1]);
    }
    return result;
  }
  const map = (node: Node) => fields(node?.name === "Map" ? children(node) : []);
  function dependency(name: string, version: string | null): Dependency[] {
    if (!version || version.length > 256 || name.length > 512) return [];
    if (name === "org.clojure/clojure" || name === "org.clojure/clojurescript") return [];
    return [{ name, version }];
  }
  function vector(node: Node) {
    if (node?.name !== "Vector") return [];
    return children(node).flatMap(entry => {
      if (entry.name !== "Vector") return [];
      const [name, version] = children(entry);
      return dependency(text(name), literal(version));
    });
  }
  function edn(deps: Fields) {
    return [...deps.keys()].sort().flatMap(name => {
      const config = deps.get(name);
      return dependency(name, literal(config) ?? literal(map(config).get("mvn/version")));
    });
  }

  const result: Manifest = {
    name: repo, version: null, description: null, dependencies: [], plugins: [], profiles: [],
  };
  const forms = children(tree.topNode);
  if (file === "deps.edn") {
    if (forms[0]?.name !== "Map") return null;
    const root = map(forms[0]);
    result.dependencies = edn(map(root.get("deps")));
    const aliases = map(root.get("aliases"));
    for (const alias of [...aliases.keys()].sort()) {
      const options = map(aliases.get(alias));
      const deps = options.has("replace-deps") ? map(options.get("replace-deps"))
        : new Map([...map(options.get("extra-deps")), ...map(options.get("override-deps"))]);
      const entries = edn(deps);
      if (entries.length) result.profiles.push([alias, entries]);
    }
    return result;
  }

  for (const form of forms) {
    if (form.name !== "List") continue;
    const [op, ...args] = children(form);
    if (text(op) === "def") {
      const value = literal(args[1]);
      if (value) definitions.set(text(args[0]), value);
    }
    if (file === "build.boot" && text(op) === "set-env!") {
      const deps = fields(args).get("dependencies");
      if (deps?.name !== "Vector") return null;
      result.dependencies = vector(deps);
      return result;
    }
    if (file === "project.clj" && text(op) === "defproject" && args.length >= 2) {
      result.name = text(args[0]);
      result.version = literal(args[1]);
      const project = fields(args.slice(2));
      result.description = literal(project.get("description"));
      result.dependencies = vector(project.get("dependencies"));
      result.plugins = vector(project.get("plugins"));
      for (const [name, profile] of map(project.get("profiles"))) {
        if (/^\d/.test(name)) continue;
        const options = map(profile);
        const deps = [...vector(options.get("dependencies")), ...vector(options.get("plugins"))];
        if (deps.length) result.profiles.push([name, deps]);
      }
      return result;
    }
  }
  return null;
}
