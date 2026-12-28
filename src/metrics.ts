type Outcome = "none" | "hit" | "miss" | "stale";
export type Failure = "timeout" | "rate_limit" | "server" | "invalid" | "other";

export class Measurements {
  event = "versions_request" as const;
  route: "home" | "find" | "index" | "status.svg" | "status.png" | "status.json" | "downloads.svg" | "other" = "other";
  status = 0;
  rendered: Outcome = "none";
  report: Outcome | "missing" = "none";
  registryFetches = 0;
  upstreamFailures: Record<string, Partial<Record<Failure, number>>> = {};
  partialSaved = 0;
  partialResumed = 0;
  pending = 0;
  stale = 0;
  kvHits = 0;
  kvMisses = 0;
  kvErrors = 0;

  failure(host: string, reason: Failure) {
    const counts = this.upstreamFailures[host] ??= {};
    counts[reason] = (counts[reason] ?? 0) + 1;
  }
}
