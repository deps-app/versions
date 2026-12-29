# Deps Versions on Cloudflare Workers

## Local development

Use Node.js 24 and npm. The Cloudflare Vite plugin runs the Worker locally with the same asset binding used in production.

```sh
npm ci
npm run check
npm test
npm run build
npm run dev
```

The tests use fixtures. Neither tests nor builds need Cloudflare credentials. Local requests to real projects use GitHub, Clojars and Maven Central. Local KV state lives under `.wrangler/state` and stays separate from production.

Use `npm run dev` for development. Use `npm run build` followed by `npm run preview` to test the production bundle locally. Run the smoke checks against the preview URL. They check the hashed filenames and production cache headers.

Vite generates the static homepage from `home()` in `src/views.ts`. On older checkouts, it moves the previous generated `public/index.html` into `.wrangler/` so the development server serves the new page. The client entry is named `app` so its stylesheet and the Worker's import of `src/app.css` share one URL. The Worker imports `src/report.js` as a URL for the badge picker, version copying and download count. Both files get content hashes in their filenames. Browsers cache them for one day and fonts for 30 days. Images and fonts in `public/` keep their original paths.

The build selects `CLOUDFLARE_ENV=production` and writes the Worker and static assets to `dist/`. The Cloudflare Vite plugin writes `.wrangler/deploy/config.json` so Wrangler uploads that build. Build in the same checkout before using Wrangler to upload a version. The npm deployment scripts do this automatically.

## What gets checked

The Worker looks on the default branch of a public GitHub repository for the first usable `project.clj`, `build.boot` or `deps.edn`, in that order. The Clojure parser reads data without executing the build. Computed expressions, local roots and Git dependencies can be skipped. For Leiningen, simple unquoted references to earlier string definitions are supported. Clojure and ClojureScript themselves are excluded.

Status badges count direct dependencies without `^:antq/exclude` metadata. HTML and JSON also show Leiningen plugins, nonnumeric profiles and deps.edn aliases. Alias overrides take precedence over extra dependencies. Replacement dependencies take precedence over both. The comparison uses numeric releases from Maven metadata, including multi-part versions. It skips snapshots and qualified releases. As in the old service, an artifact with no known newer release counts as current. A registry timeout or server error fails the check.

The report checks excluded entries for newer versions and lists them separately. In `status.json`, `file` identifies the manifest. Excluded entries have `excluded: true` and both status flags are false. Each stats object counts them in `total` and `excluded` only. The status badge can skip these lookups, so a later full report may need to fetch more versions.

## Cost and freshness

- Registry metadata comes from Clojars and [Google Cloud's Maven Central mirror](https://docs.cloud.google.com/docs/buildpacks/java#google_cloud_hosted_maven_central_mirror). The direct Maven Central endpoint returned HTTP 403 from the deployed Worker. Newly published releases may take time to reach the mirror.
- [Workers Static Assets](https://developers.cloudflare.com/workers/static-assets/billing-and-limitations/) serves the homepage, CSS, JavaScript, fonts and images without invoking the Worker.
- Dynamic requests invoke the Worker even on a cache hit. The [Cache API](https://developers.cloudflare.com/workers/runtime-apis/cache/) stores rendered responses and reports in the serving data center. Query strings do not bypass the cache. HTML, JSON and status images share a 30-minute freshness window. Browsers can reuse status badges for the rest of that window. HTML and JSON allow up to five minutes of reuse and 30 seconds of background revalidation. Both intervals count toward the same deadline.
- Download badges stay fresh for 24 hours, or one hour for a missing artifact. Missing projects stay cached for ten minutes at the edge and up to five minutes in the browser.
- Conditional GET and HEAD requests can send `If-None-Match` with the ETag from a report or badge. Badges also accept `If-Modified-Since` when the request omits `If-None-Match`. A matching request returns a bodyless 304 with the remaining cache lifetime.
- If a refresh fails, the Worker can reuse reports and dependency statuses for up to 24 hours from the original check, and download counts for up to 48 hours. SVG and PNG share the last dependency status even when the badge check stopped early. A stale response has `X-Versions-Cache: STALE` and a cache lifetime of at most one minute. A failed refresh never restarts the clock.
- The Worker requests edge caching for GitHub files for ten minutes and registry responses for six hours. A warm isolate holds up to 2,048 release results. For the remaining coordinates the Worker checks the `RELEASES` KV namespace before it calls both registries. A release lasts six hours. A successful lookup without a numeric release lasts one hour. KV errors leave the registry lookup available.
- On [Workers Paid](https://developers.cloudflare.com/workers/platform/limits/), each request checks up to 100 cold coordinates, three at a time. The 320 subrequests allow for 200 registry requests, 100 KV writes, one bulk KV read, GitHub, cache operations and assets. [KV bills reads per key](https://developers.cloudflare.com/kv/platform/pricing/), including bulk reads.
- A red badge can finish after the first outdated batch. If more work is required, the Worker saves progress and returns HTTP 503 with `Retry-After` until a later request completes the check. Project pages request up to three automatic browser refreshes. Resume requests need to reach the same data center before eviction. Cache entries are best effort.
- Upstream reads time out after six seconds each. The size limits are 128 KiB per manifest, 512 KiB per metadata file and 1 MiB per downloads response. Monitor CPU time, errors and requests in the Cloudflare dashboard.

## Inspect requests

In [Workers Logs](https://developers.cloudflare.com/workers/observability/logs/workers-logs/), select `deps-versions` and filter for `event = versions_request`. Each dynamic request writes one summary. Group by `route` and HTTP `status` to separate badges, pages and API responses. An HTTP 502 can appear even when the Worker completed without an exception.

| Question | Fields |
| --- | --- |
| How often did a cache serve a request? | Group by `rendered` or `report`. Exclude `none` for layers the request skipped. Count `stale` separately from fresh hits. |
| How much registry work did we do? | Sum `registryFetches`. Compare `kvHits`, `kvMisses` and `kvErrors` across requests. |
| Which upstream failed? | Inspect `upstreamFailures` by hostname and reason. Filter for `stale = 1` to see which requests used a fallback. |
| Did a check take multiple requests? | Sum `partialSaved`, `partialResumed` and `pending`. A badge can save progress for a later full report without returning a 503. |

Filter for `event = versions_cache_write_failed` to find background write errors by cache. The summary omits repository names, dependency names and URLs. Production disables automatic invocation logs and redacts query strings.

Run `npm run dev` to see these events locally. Request `/clojurewerkz/elastisch/status.svg` twice. After the first successful request finishes writing to the cache, the next request should show `rendered: hit` and `registryFetches: 0`.

## Automatic releases

[GitHub Actions](https://github.com/deps-app/versions/actions/workflows/test.yml) runs type checking, unit tests and a production bundle dry run on pull requests and pushes to `master`. Pull requests never deploy. A passing push to `master` automatically runs these steps in order.

1. Upload a tagged candidate to `deps-versions` and test its [version URL](https://developers.cloudflare.com/workers/versions-and-deployments/version-urls/). The run summary links to the candidate. Failed checks stop the release.
2. Verify the commit still heads `master`. Promote the exact tested version on [versions.deps.co](https://versions.deps.co).
3. Wait for the edge to serve the new `X-Versions-Release` header and repeat the live checks. If production fails twice, the script restores the previous version and rechecks it, provided nobody else has deployed in the meantime.

Deployments run one at a time. To redeploy the current revision, use **Run workflow** on `master`. The deployed version’s message records the Git commit. A manual traffic split blocks the script to avoid overwriting a gradual rollout.

The `cloudflare-deploy` GitHub environment admits only `master`. It supplies the `CLOUDFLARE_ACCOUNT_ID` variable and `CLOUDFLARE_API_TOKEN` secret. For rotation, create a token for external CI/CD in the settings of the `deps-versions` Worker and update the environment secret. Verify a deployment before revoking the old token. The release script uses version uploads and deployments so it needs no DNS or route edits.

## Verification and rollback

Run these from the repository root after `npm ci`. Pass a Worker version ID as a second argument to wait for that release.

```sh
npm run deploy  # upload only, then use the printed Version Preview URL
node scripts/smoke.ts "$PREVIEW_URL"
node scripts/smoke.ts https://versions.deps.co
```

The checks make live requests and assume a stable Cloudflare data center for the repeated cache hit. For manual recovery, authenticate with `npx wrangler login`, check the Deps account with `npx wrangler whoami` and set `CLOUDFLARE_ACCOUNT_ID` to that account. Use `npx wrangler deployments list --env production` to identify a known good version and `npx wrangler rollback VERSION_ID --env production` to restore it. Verify production and revert the bad commit on `master` before the next release.

## Infrastructure

The production Worker and its version previews share the `deps-versions-releases` KV namespace in the Deps account. Keys look like `release/v1/org/clojure/tools.reader`. Each value holds a numeric version string or `null` and an absolute expiry time in milliseconds. Change the key prefix if the version selection rules or record format change. The Worker can rebuild the cache on demand.

The Worker handles every request to `versions.deps.co/*`. Cloudflare proxies an [originless AAAA record](https://developers.cloudflare.com/dns/manage-dns-records/how-to/create-dns-records/) pointing to `100::`. Keep the proxy enabled and the Worker route in place during rollbacks. The zone’s **Deps Versions HTTPS** rule redirects HTTP to HTTPS for this hostname only.

If changing triggers, review `wrangler.jsonc` and use `npx wrangler triggers deploy --env production` with a route-authorized login. For initial provisioning only, `npm run deploy:production` publishes immediately and configures triggers.
