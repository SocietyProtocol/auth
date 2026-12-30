import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { signingKeys } from './harness.ts';
import { startTestDatabase, type TestDatabase } from './kit/databases.ts';

// The files that `pnpm build` makes, started like in the image.
const dist = new URL('../dist/', import.meta.url).pathname;
if (!existsSync(`${dist}main.js`)) throw new Error('Run "pnpm build" first.');
let database: TestDatabase;
beforeAll(async () => void (database = await startTestDatabase({ migrated: false })));
afterAll(() => database.stop());

async function freePort(): Promise<number> {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as { port: number };
  server.close();
  await once(server, 'close');
  return port;
}

it('migrates, starts, and knows when it is set up wrongly', async () => {
  const env = {
    APP_ENV: 'local',
    PORT: String(await freePort()),
    AUTH_ORIGIN: 'https://auth.test',
    WIKI_ORIGIN: 'https://wiki.test',
    WIKI_CLIENT_SECRET: 'local-only-wiki-secret-0123456789abcdef',
    CHAIN_ID: '31337',
    RPC_URLS: 'http://127.0.0.1:1',
    AUTH_DATABASE_URL: database.app,
    AUTH_OWNER_DATABASE_URL: database.owner,
    AUTH_SIGNING_KEYS: await signingKeys(),
    AUTH_COOKIE_KEYS: 'local-only-cookie-key-0123456789abcdef',
  };
  const run = (file: string, changed = {}) =>
    promisify(execFile)(process.execPath, [dist + file], { env: { ...env, ...changed } });
  expect((await run('migrate.js')).stdout).toBe('auth: 0001_base.sql\n');
  expect((await run('migrate.js')).stdout).toBe('auth: up to date\n');

  const service = spawn(process.execPath, [`${dist}main.js`], {
    env,
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = once(service, 'exit');
  try {
    await once(service.stdout, 'data'); // "ready"
    const origin = `http://127.0.0.1:${env.PORT}`;
    expect((await fetch(`${origin}/readyz`)).status).toBe(200);
    // The style sheet and the script are there too.
    const page = await (await fetch(`${origin}/session/end/success`)).text();
    const style = await fetch(origin + page.match(/href="(\/assets\/[^"]+)"/)![1]);
    expect(style.headers.get('content-type')).toContain('text/css');
    await run('check.js');
    await expect(run('check.js', { WIKI_ORIGIN: 'https://other.test' })).rejects.toThrow(
      'It does not start a sign-in for the Outpost Wiki',
    );
    await expect(run('check.js', { AUTH_ORIGIN: 'https://other.test' })).rejects.toThrow(
      'It gives another address than AUTH_ORIGIN',
    );
  } finally {
    service.kill();
  }
  expect((await exited)[0]).toBe(0);
});
