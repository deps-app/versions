#!/usr/bin/env bash
set -euo pipefail

base=https://versions.deps.co
export WRANGLER_HIDE_BANNER=true
wrangler=node_modules/.bin/wrangler
tag="ci-${GITHUB_RUN_ID}-${GITHUB_RUN_ATTEMPT}"
message="deps-app/versions@${GITHUB_SHA}"
current_version() {
  "$wrangler" deployments status --env production --json |
    jq -er '.versions | select(length == 1 and .[0].percentage == 100) | .[0].version_id'
}

# Use the existing triggers. The CI token cannot change DNS or routes.
previous=$(current_version)
"$wrangler" versions upload --env production --tag "$tag" --message "$message"
version=$("$wrangler" versions list --env production --json |
  jq -er --arg tag "$tag" '.[] | select(.annotations["workers/tag"] == $tag) | .id')
preview="https://${version:0:8}-deps-versions.deps-572.workers.dev"
echo "Checking [$version]($preview) before production" >> "$GITHUB_STEP_SUMMARY"
verify() {
  env -u CLOUDFLARE_API_TOKEN -u GH_TOKEN node scripts/smoke.ts "$1" "$2"
}
verify "$preview" "$version" || { sleep 10 && verify "$preview" "$version"; }

# An older queued job must never promote a superseded commit.
test "$(gh api "repos/$GITHUB_REPOSITORY/commits/master" --jq .sha)" = "$GITHUB_SHA"
test "$(current_version)" = "$previous"
"$wrangler" versions deploy --env production "$version@100%" --message "$message" --yes

# A transient registry failure gets one retry before rolling back.
if verify "$base" "$version" || { sleep 10 && verify "$base" "$version"; }; then
  echo "Verified $base on $version"
  exit 0
fi

# Avoid overwriting a newer manual deployment.
if [[ "$(current_version)" == "$version" ]]; then
  echo "::error::Smoke tests failed. Restoring $previous"
  "$wrangler" versions deploy --env production "$previous@100%" --message "Rollback $message" --yes
  verify "$base" "$previous"
fi
exit 1
