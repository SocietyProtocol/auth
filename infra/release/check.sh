#!/bin/bash
# The last look before a new version counts as live. What it looks at: src/check.ts
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"
docker compose exec -T auth node check.js
