#!/bin/bash
# Everything that must pass before a change goes into main or staging: formatting, types, all tests, the deployment files
# and the image. infra/hooks/pre-push asks for it. `quick` is for every small step: formatting, types and most tests.
# The tests run in a Linux container with a database that exists only for this run: infra/test.
set -euo pipefail
cd "$(dirname "$0")/.."
quick=
[[ ${1:-} != quick ]] || quick=quick
compose=(docker compose -p "outpost-auth-test-$$" -f infra/test/compose.yml)
logs=$(mktemp -d)
trap 'kill $(jobs -p) 2> /dev/null || true; "${compose[@]}" down --volumes --remove-orphans --timeout 1 --rmi local > /dev/null 2>&1; rm -r "$logs"' EXIT
trap 'exit 1' INT TERM
# The files of the last commit, or nothing while there are changes that it does not have.
version() { [[ -n $(git status --porcelain) ]] || git rev-parse 'HEAD^{tree}'; }
quietly() { "${@:2}" > "$logs/$1" 2>&1 || { cat "$logs/$1"; echo "== $1: FAILED"; return 1; }; }

if [[ ! $quick ]]; then
  tested=$(version)
  # Side by side with the tests
  quietly 'Deployment files' infra/check.sh & files=$!
  quietly 'Image' docker build --quiet -t outpost-auth:verify . & image=$!
fi
quietly 'Preparing' "${compose[@]}" build tests
quietly 'Preparing' "${compose[@]}" up --detach --wait --wait-timeout 60 postgres
[[ $quick || $tested == "$(version)" ]] || { echo 'The files changed while they were copied.' >&2; exit 1; }
echo "== Prepared: $SECONDS s"
failed=
"${compose[@]}" run --rm -T tests infra/test/run.sh $quick || failed=1
if [[ $quick ]]; then
  [[ ! $failed ]] || exit 1
  echo "Passed in $SECONDS s. Before main or a release, run pnpm verify."
  exit
fi
wait "$files" || failed=1
wait "$image" || failed=1
[[ ! $failed ]] || exit 1
echo "All checks passed in $SECONDS s."
if [[ $tested && $tested == "$(version)" ]]; then
  echo "$tested" >> "$(git rev-parse --git-common-dir)/verified"
else
  echo 'Not everything is committed, so main and staging still refuse this version.'
fi
