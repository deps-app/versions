import { EdgeCache, hour } from "./cache.ts";
import { files, parseManifest, type Manifest } from "./manifest.ts";
import { coordinate, latestRelease, newer, report, type Report } from "./report.ts";
import type { Failure, Measurements } from "./metrics.ts";

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;
export type Releases = {
  get(keys: string[], type: "json"): Promise<Map<string, unknown>>;
  put(key: string, value: string, options: { expirationTtl: number }): Promise<unknown>;
};
type Options = { releases?: Releases; metrics: Measurements };

async function read(fetcher: Fetch, url: string, ttl: number, limit: number, metrics: Measurements) {
  let reason: Failure = "other";
  try {
    const response = await fetcher(url, {
      redirect: "manual",
      signal: AbortSignal.timeout(6000),
      cf: { cacheEverything: true, cacheTtlByStatus: { "200": ttl, "404": 600, "500-599": -1 } },
    });
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      if (response.status === 404) return null;
      if (response.status === 429) reason = "rate_limit";
      else if (response.status >= 500) reason = "server";
      else if (response.status === 200) reason = "invalid";
      throw new Error("Upstream request failed");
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
        reason = "invalid";
        throw new Error("Upstream response too large");
      }
      result += decoder.decode(value, { stream: true });
    }
  } catch (error) {
    if (error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name)) reason = "timeout";
    metrics.failure(new URL(url).hostname, reason);
    throw error;
  }
}

async function manifest(fetcher: Fetch, owner: string, repo: string, metrics: Measurements) {
  for (const file of files) {
    const url = `https://raw.githubusercontent.com/${owner}/${repo}/HEAD/${file}`;
    const source = await read(fetcher, url, 600, 128 * 1024, metrics);
    if (source !== null) {
      const parsed = parseManifest(file, source, repo);
      if (parsed) return parsed;
    }
  }
  return null;
}

type Release = { version: string | null; until: number };
const releases = new Map<string, Release>();
const releaseKey = (path: string) => "release/v1/" + path;
const fitsKey = (path: string) => releaseKey(path).length <= 512;

function releaseTtl(version: string | null) {
  return version === null ? hour : 6 * hour;
}

function validRelease(value: unknown): value is Release {
  if (!value || typeof value !== "object") return false;
  const { version, until } = value as Partial<Release>;
  return (version === null || typeof version === "string" && /^\d+(?:[.-]\d+)*$/.test(version))
    && typeof until === "number" && until > Date.now() && until <= Date.now() + releaseTtl(version) * 1000;
}

function remember(key: string, value: Release) {
  if (releases.size >= 2048) releases.delete(releases.keys().next().value!);
  releases.set(key, value);
}

async function allResults<T>(requests: Promise<T>[]) {
  return (await Promise.allSettled(requests)).map(result => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

async function release(cache: EdgeCache, fetcher: Fetch, key: string, { releases: kv, metrics }: Options) {
  const registries = ["https://repo.clojars.org", "https://maven-central.storage-download.googleapis.com/maven2"];
  const [clojars, central] = await allResults(registries.map(async base => {
    metrics.registryFetches++;
    const xml = await read(fetcher, `${base}/${key}/maven-metadata.xml`, 6 * hour, 512 * 1024, metrics);
    try {
      return latestRelease([xml]);
    } catch (error) {
      metrics.failure(new URL(base).hostname, "invalid");
      throw error;
    }
  }));
  const version = clojars && !newer(clojars, central) ? clojars : central;
  const expirationTtl = releaseTtl(version);
  const value = { version, until: Date.now() + expirationTtl * 1000 };
  remember(key, value);
  if (kv && fitsKey(key)) {
    cache.defer(kv.put(releaseKey(key), JSON.stringify(value), { expirationTtl }), "releases");
  }
  return version;
}

async function readReleases(paths: string[], versions: Map<string, string | null>, { releases: kv, metrics }: Options) {
  if (!kv) return;
  const keys = paths.filter(fitsKey);
  if (keys.length === 0) return;
  try {
    const values = await kv.get(keys.map(releaseKey), "json");
    for (const path of keys) {
      const value = values.get(releaseKey(path));
      if (validRelease(value)) {
        versions.set(path, value.version);
        remember(path, value);
        metrics.kvHits++;
      } else metrics.kvMisses++;
    }
  } catch {
    metrics.kvErrors++;
    metrics.kvMisses += keys.length;
  }
}

type Progress = { project: Manifest; done: [string, string | null][]; started: number };
type Snapshot = { checked: number; result: Report | null };
type BadgeStatus = { checked: number; outdated: boolean } | { checked: number; result: null };
type Age = { expires: number; stale?: true };
type Lookup = ({ project: Report } | { outdated: boolean } | { missing: true }) & Age;
export class Pending extends Error {}
const batchSize = 100;
const freshSeconds = 1800;
const missingSeconds = 600;
const downloadFresh = 24 * hour;
const downloadRetention = 48 * hour;
function remaining(started: number, fresh = freshSeconds) {
  return Math.floor((started + fresh * 1000 - Date.now()) / 1000);
}

function fallback(checked: number, retention = 24 * hour): Age {
  return { expires: Math.min(Date.now() + 60_000, checked + retention * 1000), stale: true };
}

export async function lookup(
  cache: EdgeCache, fetcher: Fetch, owner: string, repo: string, badgeOnly: boolean, options: Options,
): Promise<Lookup> {
  const { metrics } = options;
  const key = "report/v2/" + (owner + "/" + repo).toLowerCase();
  const statusKey = "badge/" + key;
  const [cached, status] = await Promise.all([
    cache.get(key).then(response => response?.json<Snapshot>()),
    badgeOnly ? cache.get(statusKey).then(response => response?.json<BadgeStatus>()) : undefined,
  ]);
  const latest = status && (!cached || status.checked > cached.checked) ? status : cached;
  if (latest) {
    const fresh = "result" in latest && latest.result === null ? missingSeconds : freshSeconds;
    const expires = latest.checked + fresh * 1000;
    if (expires > Date.now()) {
      metrics.report = "hit";
      if ("outdated" in latest) return { outdated: latest.outdated, expires };
      return latest.result ? { project: latest.result, expires } : { missing: true, expires };
    }
  }
  metrics.report = "miss";
  try {
    const partial = await (await cache.get("partial/" + key))?.json<Progress>();
    if (partial) metrics.partialResumed++;
    const project = partial?.project ?? await manifest(fetcher, owner, repo, metrics);
    if (!project) {
      const missing: Snapshot = { checked: Date.now(), result: null };
      cache.json(key, missing, missingSeconds);
      cache.json(statusKey, missing, missingSeconds);
      metrics.report = "missing";
      return { missing: true, expires: missing.checked + missingSeconds * 1000 };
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

    const outdated = () => dependencies.some(dep => newer(dep.version, versions.get(coordinate(dep.name) ?? "") ?? null));
    const paths = [...missing].slice(0, batchSize);
    if (!(badgeOnly && outdated())) await readReleases(paths, versions, options);
    let checked = 0;
    const cold = paths.filter(path => !versions.has(path));
    while (checked < cold.length && !(badgeOnly && outdated())) {
      const batch = cold.slice(checked, checked + 3);
      await allResults(batch.map(async path => {
        versions.set(path, await release(cache, fetcher, path, options));
      }));
      checked += batch.length;
    }

    const expires = started + freshSeconds * 1000;
    const skipped = badgeOnly && (dependencies.length < project.dependencies.length ||
      project.plugins.length > 0 || project.profiles.length > 0);
    const unfinished = [...missing].some(path => !versions.has(path));
    if (unfinished || skipped) {
      if (!partial || versions.size > partial.done.length) {
        cache.json("partial/" + key, { project, done: [...versions], started }, Math.max(1, remaining(started)));
        metrics.partialSaved++;
      }
      if (badgeOnly && (!unfinished || outdated())) {
        const status = { checked: started, outdated: outdated() };
        cache.json(statusKey, status, Math.max(1, remaining(started, 24 * hour)));
        return { outdated: status.outdated, expires };
      }
      metrics.pending++;
      throw new Pending();
    }
    const result = report(owner, repo, project, versions);
    cache.json(key, { checked: started, result }, Math.max(1, remaining(started, 24 * hour)));
    return { project: result, expires };
  } catch (error) {
    if (!latest || remaining(latest.checked, 24 * hour) <= 0) throw error;
    const data = "outdated" in latest ? { outdated: latest.outdated } : latest.result && { project: latest.result };
    if (!data) throw error;
    metrics.report = "stale";
    return { ...data, ...fallback(latest.checked) };
  }
}

async function downloadCount(fetcher: Fetch, owner: string, repo: string, metrics: Measurements) {
  for (const name of [owner + "/" + repo, repo]) {
    const body = await read(fetcher, "https://clojars.org/api/artifacts/" + name, 6 * hour, 1024 * 1024, metrics);
    if (body === null) continue;
    let count: number;
    try {
      count = JSON.parse(body).downloads;
      if (!Number.isSafeInteger(count) || count < 0) throw new Error("Invalid download count");
    } catch (error) {
      metrics.failure("clojars.org", "invalid");
      throw error;
    }
    if (count >= 1_000_000_000_000) return Math.floor(count / 1_000_000_000_000) + "T";
    if (count >= 1_000_000_000) return Math.floor(count / 1_000_000_000) + "B";
    if (count >= 1_000_000) return Math.floor(count / 1_000_000) + "M";
    return count < 10_000 ? String(count) : Math.floor(count / 1_000) + "K";
  }
  return null;
}

export async function downloads(
  cache: EdgeCache, fetcher: Fetch, owner: string, repo: string, metrics: Measurements,
): Promise<Age & { count: string | null }> {
  const key = "downloads/v1/" + owner + "/" + repo;
  const cached = await (await cache.get(key))?.json<{ checked: number; count: string | null }>();
  const fresh = cached?.count === null ? hour : downloadFresh;
  if (cached && remaining(cached.checked, fresh) > 0) {
    metrics.report = "hit";
    return { count: cached.count, expires: cached.checked + fresh * 1000 };
  }
  metrics.report = "miss";
  try {
    const count = await downloadCount(fetcher, owner, repo, metrics);
    const checked = Date.now();
    cache.json(key, { checked, count }, count === null ? hour : downloadRetention);
    if (count === null) metrics.report = "missing";
    return { count, expires: checked + (count === null ? hour : downloadFresh) * 1000 };
  } catch (error) {
    if (!cached || cached.count === null || remaining(cached.checked, downloadRetention) <= 0) throw error;
    metrics.report = "stale";
    return { count: cached.count, ...fallback(cached.checked, downloadRetention) };
  }
}
