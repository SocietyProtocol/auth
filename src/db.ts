import { readdir, readFile } from 'node:fs/promises';
import pg from 'pg';

// bigint columns fit in a JS number here
pg.types.setTypeParser(20, (v) => Number(v));

/** Next to the bundle in an image, in the repo when running from source. */
const MIGRATIONS = new URL(
  import.meta.url.endsWith('.ts') ? '../migrations/' : './migrations/',
  import.meta.url,
);

export function createPool(connectionString: string, max = 10): pg.Pool {
  return new pg.Pool({
    connectionString,
    max,
    statement_timeout: 15_000,
    idle_in_transaction_session_timeout: 30_000,
  });
}

/** Runs new .sql files in order, each in its own transaction. Applied files may never change. */
export async function migrate(url: string): Promise<string[]> {
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  const done: string[] = [];
  try {
    // When this job is stopped, its query ends too. Or it would go on and keep the next deploy waiting for the lock.
    await client.query(`SET client_connection_check_interval = '5s'`);
    await client.query(`SELECT pg_advisory_lock(hashtext('outpost-migrate'))`);
    await client.query(
      `CREATE TABLE IF NOT EXISTS public.migrations (name text PRIMARY KEY, sql text NOT NULL, at timestamptz NOT NULL DEFAULT now())`,
    );
    const applied = new Map<string, string>(
      (await client.query('SELECT name, sql FROM public.migrations')).rows.map((r) => [
        r.name,
        r.sql,
      ]),
    );
    for (const name of (await readdir(MIGRATIONS)).filter((f) => f.endsWith('.sql')).sort()) {
      const sql = await readFile(new URL(name, MIGRATIONS), 'utf8');
      const before = applied.get(name);
      if (before !== undefined) {
        if (before !== sql) throw new Error(`Migration ${name} was changed after it was applied`);
        continue;
      }
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query('INSERT INTO public.migrations (name, sql) VALUES ($1, $2)', [
          name,
          sql,
        ]);
        await client.query('COMMIT');
      } catch (e) {
        await client.query('ROLLBACK');
        throw new Error(`Migration ${name} failed: ${(e as Error).message}`, { cause: e });
      }
      done.push(name);
    }
    return done;
  } finally {
    await client.end();
  }
}
