import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import type { RequestListener } from 'node:http';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import { exportJWK, generateKeyPair } from 'jose';
import * as oidc from 'openid-client';
import pg from 'pg';
import { pino } from 'pino';
import { CLIENTS } from '../src/clients/index.ts';
import { loadConfig } from '../src/config.ts';
import { type AuthDeps, createAuthServer } from '../src/server.ts';
import { startChain, type TestChain, type TestWallet } from './kit/chain.ts';
import { startTestDatabase, type TestDatabase } from './kit/databases.ts';

export const SECRET = 'local-only-wiki-secret-0123456789abcdef';
const FORUM_SECRET = 'local-only-forum-secret-0123456789abcdef';
export const basic = (id: string, secret: string) =>
  `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;
export const WIKI = basic('outpost-wiki', SECRET);
export const FORUM = basic('outpost-forum', FORUM_SECRET);

/** Real HTTPS, because the cookies need it. The handler can be set once the port is known. */
async function startHttps(pem: { key: Buffer; cert: Buffer }) {
  let handler: RequestListener = (_req, res) => void res.writeHead(503).end();
  const server = createServer(pem, (req, res) => handler(req, res));
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    port: (server.address() as AddressInfo).port,
    use: (h: RequestListener) => void (handler = h),
    stop: () => {
      server.closeAllConnections();
      return new Promise((r) => server.close(r));
    },
  };
}

let certificate: { key: Buffer; cert: Buffer } | undefined;
/** One for all servers of a test file. This process trusts it; a browser has to be told to. */
export function getCertificate() {
  if (certificate) return certificate;
  const dir = mkdtempSync(join(tmpdir(), 'auth-test-'));
  const [key, cert] = [join(dir, 'key.pem'), join(dir, 'cert.pem')];
  // prettier-ignore
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-keyout', key, '-out', cert,
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,IP:127.0.0.1'], { stdio: 'ignore' });
  certificate = { key: readFileSync(key), cert: readFileSync(cert) };
  rmSync(dir, { recursive: true });
  tls.setDefaultCACertificates([...tls.getCACertificates('default'), certificate.cert.toString()]);
  return certificate;
}

/** A new AUTH_SIGNING_KEYS. */
export async function signingKeys(): Promise<string> {
  const { privateKey } = await generateKeyPair('RS256', { extractable: true });
  return JSON.stringify({ keys: [{ ...(await exportJWK(privateKey)), alg: 'RS256', use: 'sig' }] });
}

export async function startAuth(
  deps: AuthDeps = {},
  settings: Record<string, string> = {},
  clients = CLIENTS,
) {
  const [chain, database] = await Promise.all([startChain(), startTestDatabase()]);
  try {
    return await startOn(chain, database, deps, settings, clients);
  } catch (e) {
    await Promise.all([database.stop(), chain.stop()]);
    throw e;
  }
}

async function startOn(
  chain: TestChain,
  database: TestDatabase,
  deps: AuthDeps,
  settings: Record<string, string>,
  clients: typeof CLIENTS,
) {
  const pem = getCertificate();
  const [authHttp, wikiHttp] = [await startHttps(pem), await startHttps(pem)];
  const origin = `https://localhost:${authHttp.port}`;
  const wikiOrigin = `https://127.0.0.1:${wikiHttp.port}`;
  const env = {
    APP_ENV: 'local',
    AUTH_ORIGIN: origin,
    WIKI_ORIGIN: wikiOrigin,
    FORUM_ORIGIN: 'https://forum.test',
    CHAIN_ID: '31337',
    RPC_URLS: chain.rpcUrl,
    AUTH_DATABASE_URL: database.app,
    AUTH_SIGNING_KEYS: await signingKeys(),
    AUTH_COOKIE_KEYS: 'local-only-cookie-key-0123456789abcdef',
    WIKI_CLIENT_SECRET: SECRET,
    FORUM_CLIENT_SECRET: FORUM_SECRET,
    ...settings,
  };
  const start = async (changed: Record<string, string> = {}) => {
    const config = loadConfig({ ...env, ...changed }, clients);
    const server = await createAuthServer(config, { log: pino({ level: 'silent' }), ...deps });
    authHttp.use(server.handler);
    return server;
  };
  let auth = await start();
  const db = new pg.Pool({ connectionString: database.app });
  const client = await oidc.discovery(
    new URL(origin),
    'outpost-wiki',
    undefined,
    oidc.ClientSecretBasic(SECRET),
  );
  return {
    origin,
    wikiOrigin,
    chain,
    db,
    client,
    useWiki: wikiHttp.use,
    /** What stands before the service answers in its place, until the next restart. */
    cover: authHttp.use,
    /** The same service with other settings, as after a deploy. */
    async restart(changed: Record<string, string> = {}) {
      await auth.close();
      auth = await start(changed);
    },
    async stop() {
      await db.end();
      await Promise.all([authHttp.stop(), wikiHttp.stop()]);
      await auth.close();
      await Promise.all([database.stop(), chain.stop()]);
    },
  };
}
export type Auth = Awaited<ReturnType<typeof startAuth>>;

/** A browser without a screen: keeps cookies with their paths and sends the right Origin. */
export function createBrowser(origin: string, always: Record<string, string> = {}) {
  const jar = new Map<string, { value: string; path: string }>();
  async function send(url: string, init: RequestInit = {}) {
    const { pathname } = new URL(url, origin);
    const cookies = [...jar].filter(([, c]) => pathname.startsWith(c.path));
    const res = await fetch(new URL(url, origin), {
      redirect: 'manual',
      ...init,
      headers: {
        accept: 'text/html',
        ...always,
        cookie: cookies.map(([n, c]) => `${n}=${c.value}`).join('; '),
        ...init.headers,
      },
    });
    for (const line of res.headers.getSetCookie()) {
      const [, name, value] = line.match(/^([^=]+)=([^;]*)/)!;
      const path = line.match(/path=([^;]*)/i)?.[1] ?? '/';
      if (value) jar.set(name!, { value: value!, path });
      else jar.delete(name!);
    }
    return res;
  }
  return {
    jar,
    get: (url: string) => send(url),
    post: (url: string, body: object, headers: Record<string, string> = {}) =>
      send(url, {
        method: 'POST',
        headers: { origin, 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body),
      }),
    form: (url: string, fields: Record<string, string>) =>
      send(url, { method: 'POST', headers: { origin }, body: new URLSearchParams(fields) }),
  };
}
export type Browser = ReturnType<typeof createBrowser>;

/** What the wiki does to start a login. */
export async function startLogin(auth: Auth, extra: Record<string, string> = {}) {
  const verifier = oidc.randomPKCECodeVerifier();
  const state = oidc.randomState();
  const nonce = oidc.randomNonce();
  const url = oidc.buildAuthorizationUrl(auth.client, {
    redirect_uri: `${auth.wikiOrigin}/auth/callback`,
    scope: 'openid profile',
    code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
    code_challenge_method: 'S256',
    state,
    nonce,
    ...extra,
  });
  const finish = (callback: string) =>
    oidc.authorizationCodeGrant(auth.client, new URL(callback), {
      pkceCodeVerifier: verifier,
      expectedState: state,
      expectedNonce: nonce,
      idTokenExpected: true,
    });
  return { url: url.href, finish };
}

/** Opens the login page and gets the message to sign. */
export async function openLogin(auth: Auth, browser: Browser, address: string, extra = {}) {
  const { url, finish } = await startLogin(auth, extra);
  const page = (await browser.get(url)).headers.get('location')!;
  const res = await browser.post(`${page}/message`, { address });
  const { nonce, message } = (await res.json()) as { nonce: string; message: string };
  const verify = (signature: string) => browser.post(`${page}/verify`, { nonce, signature });
  return { page, nonce, message, verify, finish };
}

/** The whole login, as the wiki sees it. */
export async function login(
  auth: Auth,
  browser: Browser,
  wallet: Pick<TestWallet, 'address' | 'signMessage'>,
) {
  const { message, verify, finish } = await openLogin(auth, browser, wallet.address);
  const res = await verify(await wallet.signMessage({ message }));
  const { next } = (await res.json()) as { next: string };
  const callback = (await browser.get(next)).headers.get('location')!;
  return finish(callback);
}
