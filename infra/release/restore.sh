#!/bin/bash
# Puts the copy in the folder $1 into a new, empty database. Started by outpost-restore, see docs/runbooks/restore.md in the wiki repo.
# Refuses when somebody already signed in. When it stops halfway, run it again: the database is replaced completely or
# not at all. After the line "auth: … all as in the backup" the data is in. From there, deploy the current digest instead.
set -euo pipefail
folder=${1:?}
cd "$(dirname "$(readlink -f "$0")")"
. ./database.sh

used=$(db psql -qXAt -U postgres -d outpost_auth -c 'SELECT (SELECT count(*) FROM profiles) + (SELECT count(*) FROM sign_requests)')
[[ $used == 0 ]] || {
  echo "This database is in use: $used people and requests to sign. Nothing was changed." >&2
  echo "Did a restore stop after it said \"auth: … all as in the backup\"? Then the data is in: outpost-release auth $(cat digest)" >&2
  exit 1
}

docker compose stop auth
replace "$folder" auth
docker compose run --rm migrate
docker compose up --detach --wait --wait-timeout 180 auth
echo 'Restored. Everyone signs in again.'
