#!/bin/bash
# Sourced by the scripts next to it: everything about PostgreSQL. The wiki repo and the repo of the login service have the
# same file, byte for byte: a fix belongs in both. The database <name> is called outpost_<name> and belongs to
# <name>_owner.
db() { docker compose exec -T postgres "$@"; }
setting() { sed -n "s/^$2=//p" "env/$1.env"; } # setting <service> <NAME>

# ── Before a deploy ── These collect statements, and prepare_database runs them. All are safe to repeat.
sql=
role() { # role <name> <address with its password>: so a new password in SSM needs nothing but a deploy
  [[ $2 =~ ^postgres://$1:([0-9a-f]{32,})@postgres:5432/ ]] ||
    { echo "The address for $1 must look like postgres://$1:<32 or more of 0-9 a-f>@postgres:5432/…" >&2; exit 1; }
  sql+="SELECT 'CREATE ROLE $1' WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '$1') \\gexec
ALTER ROLE $1 LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD '${BASH_REMATCH[1]}';
"
}
database() { # database <name> <roles that use it, with commas>
  sql+="SELECT 'CREATE DATABASE outpost_$1 OWNER $1_owner TEMPLATE template0 ENCODING ''UTF8'' LOCALE_PROVIDER icu ICU_LOCALE ''und'''
  WHERE NOT EXISTS (SELECT FROM pg_database WHERE datname = 'outpost_$1') \\gexec
REVOKE ALL ON DATABASE outpost_$1 FROM PUBLIC;
GRANT CONNECT ON DATABASE outpost_$1 TO $2;
"
}
prepare_database() {
  db psql -qX -U postgres -v ON_ERROR_STOP=1 -f - > /dev/null <<< "$sql"
  # A migration must work with the previous release too, so going back never undoes one.
  [[ -n ${GOING_BACK:-} ]] || docker compose run --rm migrate
}

# ── Backup and restore ──
dump() { # dump <folder> <name> <tables without their rows>…
  local tables=("${@:3}")
  db pg_dump -U postgres -Fc "outpost_$2" "${tables[@]/#/--exclude-table-data=}" > "$1/$2.dump"
  # Rows per table, read from the copy itself, to compare after a restore.
  db pg_restore --data-only -f - < "$1/$2.dump" |
    awk '/^COPY / { table = $2; rows = 0; next } table && /^\\\.$/ { print table, rows; table = ""; next } table { rows++ }' |
    sort > "$1/$2.rows"
}
replace() { # replace <folder> <name>: completely or not at all
  local as=(-U "$2_owner" -d "outpost_$2") # so that everything belongs to the owner, as after the migrations
  db pg_restore --no-owner -f - < "$1/$2.dump" > "$1/$2.sql"
  {
    cat << 'SQL'
SELECT format('DROP SCHEMA %I CASCADE', nspname) FROM pg_namespace WHERE nspname IN ('app', 'idx', 'pgboss', 'public') \gexec
CREATE SCHEMA public; GRANT USAGE ON SCHEMA public TO PUBLIC;
SQL
    cat "$1/$2.sql"
  } | db psql -qX --single-transaction -v ON_ERROR_STOP=1 "${as[@]}" -f - > /dev/null
  while read -r table _; do echo "SELECT '$table', count(*) FROM $table;"; done < "$1/$2.rows" |
    db psql -qXAt -F ' ' -v ON_ERROR_STOP=1 "${as[@]}" -f - > "$1/$2.restored"
  diff "$1/$2.rows" "$1/$2.restored" || { echo "The $2 database has other row counts than the backup" >&2; exit 1; }
  rm "$1/$2.dump" "$1/$2.sql"
  echo "$2: $(wc -l < "$1/$2.rows") tables, $(awk '{ n += $2 } END { print n }' "$1/$2.rows") rows, all as in the backup"
}
