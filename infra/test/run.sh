#!/bin/bash
# The tests, inside the container of infra/test/compose.yml. `run.sh quick` leaves out the browser and the built files.
set -euo pipefail
beside() { # beside <command>…: all at the same time, and then what each had to say
  local -A jobs
  local failed=0 name
  for name; do "$name" > "/tmp/$name.log" 2>&1 & jobs[$name]=$!; done
  for name; do
    if wait "${jobs[$name]}"; then echo "== $name: passed"; else
      echo "== $name: FAILED"
      failed=1
    fi
    cat "/tmp/$name.log"
  done
  return "$failed"
}
format() { pnpm exec prettier --check .; }
types() { pnpm check; }
build() { pnpm build; }

if [[ ${1:-} == quick ]]; then
  tests() { pnpm test --exclude 'test/{browser,built}.test.ts'; }
  beside format types tests
else
  tests() { build && pnpm test; }
  beside format types tests
fi
