#!/bin/bash
# Checks every deployment file without touching any account. Needs only Docker and Node. CI runs it too.
set -euo pipefail
cd "$(dirname "$0")/.."
in_repo() { docker run --rm --volume "$PWD:/repo" --workdir "/repo/$1" "${@:2}"; }
SHELLCHECK=koalaman/shellcheck:v0.12.0@sha256:c9a9cafadb136460fb5a362f6d111427486be1762adb3493d80a56a53c1cc00f
ACTIONLINT=rhysd/actionlint:1.7.12@sha256:b1934ee5f1c509618f2508e6eb47ee0d3520686341fec936f3b79331f9315667

echo '== Settings list matches what the service reads'
node infra/check-settings.ts

echo '== Scripts'
in_repo infra "$SHELLCHECK" check.sh verify.sh hooks/pre-push test/run.sh github/build.sh github/deploy.sh github/login.sh github/marks.sh github/push.sh \
  release/backup.sh release/before-deploy.sh release/check.sh release/database.sh release/restore.sh

echo '== Compose'
work=$(mktemp -d) # small, and left for the system to clean up
cp infra/release/compose.yml "$work"
mkdir "$work/env"
for service in common auth migrate cloudflared postgres; do
  echo "SPECIAL=\$b\"c'd" > "$work/env/$service.env"
done
(cd "$work" && AUTH_IMAGE=x@sha256:0000000000000000000000000000000000000000000000000000000000000000 \
  docker compose --profile '*' config --format json) | node infra/check-compose.mjs

echo '== Workflows'
in_repo . "$ACTIONLINT" -color
deploy=.github/workflows/deploy.yml
grep -q "refs/heads/main' && github.run_attempt == 1$" $deploy ||
  { echo 'A re-run could put an old release on production without a person who may deploy' >&2; exit 1; }
[[ $(grep -c 'uses: actions/checkout@' $deploy) == $(grep -cF "ref: \${{ inputs.commit }}" $deploy) ]] ||
  { echo 'The login service must be deployed from the commit that a person named' >&2; exit 1; }
if grep -vE '^ *#' $deploy | grep 'uses:' | grep -v 'uses: actions/checkout@'; then
  echo 'deploy.yml may use nothing but the checkout: whatever runs there can become the deploy role' >&2; exit 1
fi
