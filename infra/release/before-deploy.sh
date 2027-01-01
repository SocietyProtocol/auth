#!/bin/bash
# Runs before each deploy: the database, its roles with the passwords from SSM, and the migrations. Safe to repeat.
# test/kit/databases.ts gives the tests the same database and roles.
set -euo pipefail
cd "$(dirname "$0")"
. ./database.sh
docker compose up --detach --wait --wait-timeout 300 postgres

role auth_owner "$(setting migrate AUTH_OWNER_DATABASE_URL)"
role auth_app "$(setting auth AUTH_DATABASE_URL)"
database auth auth_app
prepare_database
