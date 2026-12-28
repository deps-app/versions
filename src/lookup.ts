import { EdgeCache, hour } from "./cache.ts";
import { files, parseManifest, type Manifest } from "./manifest.ts";
import { coordinate, latestRelease, newer, report, type Report } from "./report.ts";

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

async function read(fetcher: Fetch, url: string, ttl: number, limit: number) {
  const response = await fetcher(url, {
    redirect: "manual",
    signal: AbortSignal.timeout(6000),
    cf: { cacheEverything: true, cacheTtlByStatus: { "200": ttl, "404": 600, "500-599": -1 } },
  });
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel();
    if (response.status === 404) return null;
    throw new Error(`Upstream ${new URL(url).hostname} returned ${response.status}`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let result = "", bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return result + decoder.decode();
    bytes += value.byteLength;
    if (bytes > limit) {
      await reader.cancel();
      throw new Error("Upstream response too large");
    }
    result += decoder.decode(value, { stream: true });
  }
}

async function manifest(fetcher: Fetch, owner: string, repo: string) {
  for (const file of files) {
    const url = `https://raw.githubusercontent.com/${owner}/${repo}/HEAD/${file}`;
    const source = await read(fetcher, url, 600, 128 * 1024);
    if (source !== null) {
      const parsed = parseManifest(file, source, repo);
      if (parsed) return parsed;
    }
  }
  return null;
}

// Only plain data lives across requests. Streams and promises belong to the
// invocation that created them. The edge also caches the underlying XML.
const releases = new Map<string, { version: string | null; until: number }>();
async function release(fetcher: Fetch, key: string) {
  const xml = await Promise.all(["https://repo.clojars.org", "https://maven-central.storage-download.googleapis.com/maven2"]
    .map(base => read(fetcher, `${base}/${key}/maven-metadata.xml`, 6 * hour, 512 * 1024)));
  const version = latestRelease(xml);
  if (releases.size >= 2048) releases.delete(releases.keys().next().value!);
  releases.set(key, { version, until: Date.now() + (version ? 6 * hour : hour) * 1000 });
  return version;
}

type Progress = { project: Manifest; done: [string, string | null][]; started: number };
type Snapshot = { checked: number; result: Report | null };
type Lookup = { project: Report; ttl: number } | { outdated: boolean; ttl: number } | null;
export class Pending extends Error {}

// Each coordinate needs two registry requests. Keep the remaining 20
// subrequests for GitHub, cache access and assets on Workers Paid.
const batchSize = 100;
const freshSeconds = 1800;
function remaining(started: number) {
  return freshSeconds - Math.floor((Date.now() - started) / 1000);
}

export async function lookup(
  cache: EdgeCache, fetcher: Fetch, owner: string, repo: string, badgeOnly: boolean,
): Promise<Lookup> {
  const key = "report/v2/" + (owner + "/" + repo).toLowerCase();
  const cached = await (await cache.get(key))?.json<Snapshot>();
  if (cached && remaining(cached.checked) > 0) {
    return cached.result ? { project: cached.result, ttl: remaining(cached.checked) } : null;
  }

  try {
    const partial = await (await cache.get("partial/" + key))?.json<Progress>();
    const project = partial?.project ?? await manifest(fetcher, owner, repo);
    if (!project) {
      cache.json(key, { checked: Date.now(), result: null }, 600);
      return null;
    }
    const started = partial?.started ?? Date.now();
    const versions = new Map(partial?.done);
    const dependencies = badgeOnly ? project.dependencies.filter(dep => !dep.excluded)
      : [...project.dependencies, ...project.plugins, ...project.profiles.flatMap(p => p[1])];
    const missing = new Set<string>();
    for (const { name } of dependencies) {
      const path = coordinate(name);
      if (!path || versions.has(path)) continue;
      const known = releases.get(path);
      if (known && known.until > Date.now()) versions.set(path, known.version);
      else missing.add(path);
    }

    // A single newer release settles a red badge. Never infer a green badge
    // or publish report totals until all required checks have finished.
    const outdated = () => dependencies.some(dep =>
      newer(dep.version, versions.get(coordinate(dep.name) ?? "") ?? null));
    const paths = [...missing].slice(0, batchSize);
    let checked = 0;
    while (checked < paths.length && !(badgeOnly && outdated())) {
      const batch = paths.slice(checked, checked + 3);
      await Promise.all(batch.map(async path => {
        versions.set(path, await release(fetcher, path));
      }));
      checked += batch.length;
    }

    const ttl = Math.max(1, remaining(started));
    const skipped = badgeOnly && (dependencies.length < project.dependencies.length ||
      project.plugins.length > 0 || project.profiles.length > 0);
    if (checked < missing.size || skipped) {
      if (!partial || versions.size > partial.done.length) {
        cache.json("partial/" + key, { project, done: [...versions], started }, ttl);
      }
      if (badgeOnly && (checked === missing.size || outdated())) return { outdated: outdated(), ttl };
      throw new Pending();
    }
    const result = report(owner, repo, project, versions);
    cache.json(key, { checked: started, result }, 24 * hour);
    return { project: result, ttl };
  } catch (error) {
    if (cached?.result) return { project: cached.result, ttl: 60 };
    throw error;
  }
}

export async function downloads(fetcher: Fetch, owner: string, repo: string) {
  for (const name of [owner + "/" + repo, repo]) {
    const body = await read(fetcher, "https://clojars.org/api/artifacts/" + name, 6 * hour, 1024 * 1024);
    if (body === null) continue;
    const count = JSON.parse(body).downloads;
    if (!Number.isSafeInteger(count) || count < 0) throw new Error("Invalid download count");
    if (count >= 1_000_000_000_000) return Math.floor(count / 1_000_000_000_000) + "T";
    if (count >= 1_000_000_000) return Math.floor(count / 1_000_000_000) + "B";
    if (count >= 1_000_000) return Math.floor(count / 1_000_000) + "M";
    return count < 10_000 ? String(count) : Math.floor(count / 1_000) + "K";
  }
  return null;
}
