import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { migrate } from '../../src/db.ts';

const ADMIN =
  process.env.TEST_POSTGRES_URL ?? 'postgres://postgres:local-only@127.0.0.1:15435/postgres';
const PASSWORD = 'local-only';

async function asAdmin<T>(work: (admin: pg.Client) => Promise<T>): Promise<T> {
  const admin = new pg.Client({ connectionString: ADMIN });
  await admin.connect();
  try {
    return await work(admin);
  } finally {
    await admin.end();
  }
}

export interface TestDatabase {
  /** For migrations. */
  owner: string;
  /** For the service. */
  app: string;
  stop(): Promise<void>;
}

/** A fresh database with the same roles and rights as infra/release/before-deploy.sh gives. */
export async function startTestDatabase({ migrated = true } = {}): Promise<TestDatabase> {
  const name = `outpost_auth_t${randomBytes(6).toString('hex')}`;
  const urlFor = (role: string) => {
    const url = new URL(ADMIN);
    url.username = role;
    url.password = PASSWORD;
    url.pathname = `/${name}`;
    return url.href;
  };
  const database = {
    owner: urlFor('auth_owner'),
    app: urlFor('auth_app'),
    stop: () =>
      asAdmin(async (admin) => {
        const drop = `DROP DATABASE IF EXISTS ${name}`;
        // First without force, which waits some seconds for connections that are just closing. Cutting one off is an
        // error in the test that owns it.
        await admin.query(drop).catch(() => admin.query(`${drop} WITH (FORCE)`));
      }),
  };
  await asAdmin(async (admin) => {
    await admin.query(`SELECT pg_advisory_lock(hashtext('outpost-roles'))`); // tests run side by side
    for (const role of ['auth_owner', 'auth_app']) {
      const { rowCount } = await admin.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
      if (!rowCount) await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${PASSWORD}'`);
    }
    await admin.query(`CREATE DATABASE ${name} OWNER auth_owner`);
    await admin.query(`REVOKE ALL ON DATABASE ${name} FROM PUBLIC`);
    await admin.query(`GRANT CONNECT ON DATABASE ${name} TO auth_app`);
  });
  if (migrated)
    await migrate(database.owner).catch(async (e) => {
      await database.stop();
      throw e;
    });
  return database;
}
