#!/bin/bash
# Writes a copy of the database into the folder $1: names and pictures, and open requests to sign something. No accounts
# are in it, because an account is a wallet. Left out: logins and tokens, so that nobody can use a copy to sign in, and
# after a restore everyone signs in again. Also the counted tries, which hold network addresses.
set -euo pipefail
cd "$(dirname "$(readlink -f "$0")")"
. ./database.sh
dump "${1:?}" auth oidc_payloads login_nonces rate_counters
