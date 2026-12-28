import type { Dependency, Manifest } from "./manifest.ts";

export function coordinate(name: string) {
  const [group, artifact = group] = name.split("/");
  if (!/^[\w-]+(?:\.[\w-]+)*(?:\/[\w-]+(?:\.[\w-]+)*)?$/.test(name)) return null;
  return group.replaceAll(".", "/") + "/" + artifact;
}

// Maven versions often have four or more numeric components. Compare digits
// without converting large timestamps into lossy JavaScript numbers.
function compare(a: string, b: string) {
  const parts = (v: string) => v.split(/[.+-]/).map(s => s.replace(/^0+/, ""));
  const left = parts(a);
  const right = parts(b);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const x = left[i] ?? "", y = right[i] ?? "";
    if (x !== y) return x.length - y.length || (x < y ? -1 : 1);
  }
  return 0;
}

export function latestRelease(metadata: (string | null)[]): string | null {
  let best: string | null = null;
  for (const xml of metadata) {
    if (xml === null) continue;
    if (!xml.includes("<metadata") || !xml.includes("</metadata>")) throw new Error("Invalid Maven metadata");
    for (const [, version] of xml.matchAll(/<version>\s*(\d+(?:[.-]\d+)*)\s*<\/version>/g)) {
      if (!best || compare(version, best) > 0) best = version;
    }
  }
  return best;
}

export function newer(version: string, latest: string | null) {
  const match = /^(\d+(?:[.-]\d+)*)(.*)$/.exec(version);
  if (!latest || !match) return false;
  const order = compare(latest, match[1]);
  return order > 0 || (order === 0 && /^[.-]?(?:alpha|beta|rc|snapshot|milestone|m\d|preview)/i.test(match[2]));
}

export type Checked = ReturnType<typeof check>;
function check(dep: Dependency, versions: Map<string, string | null>) {
  const latest = versions.get(coordinate(dep.name) ?? "") ?? null;
  const available = newer(dep.version, latest);
  const outdated = !dep.excluded && available;
  return {
    ...dep,
    "is-up-to-date": !dep.excluded && !outdated,
    "is-out-of-date": outdated,
    "latest-version": available ? latest! : dep.version,
  };
}

function stats(deps: Checked[]) {
  const total = deps.length;
  const old = deps.filter(d => d["is-out-of-date"]).length;
  const excluded = deps.filter(d => d.excluded).length;
  return {
    total, excluded, "up-to-date": total - old - excluded, "out-of-date": old,
    "is-up-to-date": old === 0, "is-out-of-date": old > 0,
  };
}

export type Report = ReturnType<typeof report>;
export function report(owner: string, repo: string, manifest: Manifest, versions: Map<string, string | null>) {
  const checked = (deps: Dependency[]) => deps.map(d => check(d, versions));
  const group = (deps: Dependency[]) => {
    const dependencies = checked(deps);
    return { dependencies, stats: stats(dependencies) };
  };
  const dependencies = group(manifest.dependencies);
  const plugins = checked(manifest.plugins);
  const profiles = Object.fromEntries(manifest.profiles.map(([name, deps]) => [name, group(deps)]));
  const profileDeps = Object.values(profiles).flatMap(p => p.dependencies);
  return {
    file: manifest.file, name: manifest.name, version: manifest.version, description: manifest.description,
    github: { owner, name: repo, url: `https://github.com/${owner}/${repo}` },
    dependencies,
    plugins: { plugins, stats: stats(plugins) },
    profiles: { profiles: manifest.profiles.length ? profiles : null, stats: stats(profileDeps) },
    stats: stats([...dependencies.dependencies, ...plugins, ...profileDeps]),
  };
}
