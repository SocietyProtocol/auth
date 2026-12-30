import { createHash, timingSafeEqual } from 'node:crypto';
import type { RequestListener } from 'node:http';
import { isIP } from 'node:net';
import type { Context, Middleware } from 'oidc-provider';
import { type Logger, pino } from 'pino';
import { loadAssets } from './assets.ts';
import { type Chain, createChain } from './chain.ts';
import type { Client, ClientInfo } from './clients/index.ts';
import type { Config } from './config.ts';
import { createPool } from './db.ts';
import { createEns } from './ens.ts';
import { HttpError, limit, readJson } from './http.ts';
import { createLogins, readAddress, type Signer } from './login.ts';
import { errorPage, loginPage, signLoginPage, signPage, useAssets } from './pages.ts';
import { createProfiles, type Ens } from './profiles.ts';
import { cookie, createProvider, sessionSeconds } from './provider.ts';
import { createSignRequests, type SignRequest } from './sign-requests.ts';

export interface AuthDeps {
  log?: Logger;
  chain?: Chain;
  ens?: Ens;
  fetchImage?: Parameters<typeof createProfiles>[0]['fetchImage'];
  /** How many proxies of ours add to X-Forwarded-For. With 0 the header is ignored. */
  trustedProxies?: number;
}
export interface AuthServer {
  handler: RequestListener;
  close(): Promise<void>;
}

/** Called by other servers, with a secret or token instead of cookies. Every other POST is checked for its origin. */
const SERVER_TO_SERVER = /^\/(token|me|api\/sign-requests)$/;
const CLEAN_EVERY_MS = 3600_000;

export async function createAuthServer(config: Config, deps: AuthDeps = {}): Promise<AuthServer> {
  const origin = new URL(config.AUTH_ORIGIN);
  if (origin.protocol !== 'https:')
    throw new Error('AUTH_ORIGIN must use https, or no browser keeps the cookies');
  const { log = pino({ level: config.LOG_LEVEL }), trustedProxies = 0 } = deps;
  const chainId = config.CHAIN_ID;
  const chain = deps.chain ?? createChain({ chainId, rpcUrls: config.RPC_URLS });
  const pool = createPool(config.AUTH_DATABASE_URL);
  pool.on('error', (err) => log.error({ err }, 'idle database connection failed'));

  const assets = await loadAssets();
  useAssets(assets);
  const { clients } = config;
  const profiles = createProfiles({
    pool,
    ens: deps.ens ?? (config.ENS_RPC_URL ? createEns(config.ENS_RPC_URL) : undefined),
    gateway: config.PROFILE_GATEWAY_URL
      ? { url: config.PROFILE_GATEWAY_URL, token: config.PROFILE_GATEWAY_TOKEN }
      : undefined,
    fetchImage: deps.fetchImage,
  });
  const logins = createLogins({ pool, chain, chainId, origin });
  const signRequests = createSignRequests({ pool, chain, chainId });
  const provider = createProvider({ config, pool, profiles });
  const wallet = { chainId, projectId: config.WALLETCONNECT_PROJECT_ID };
  const clientById = (id: string) => clients.find((c) => c.id === id)!;

  const pagePolicy = contentPolicy(clients, !!wallet.projectId);

  /** Everything around the pages: headers, the origin check, and readable errors. */
  const frame: Middleware = async (ctx, next) => {
    ctx.set('cache-control', 'no-store');
    ctx.set('content-security-policy', pagePolicy);
    ctx.set('x-content-type-options', 'nosniff');
    ctx.set('x-frame-options', 'DENY');
    // Not no-referrer: with it, browsers send `Origin: null` on our own forms.
    ctx.set('referrer-policy', 'same-origin');
    ctx.set('cross-origin-opener-policy', 'same-origin-allow-popups'); // some wallets open a window
    if (config.APP_ENV !== 'local') ctx.set('strict-transport-security', 'max-age=31536000');
    try {
      if (/%00/.test(ctx.url)) throw new HttpError(400, 'The request could not be read.'); // Postgres cannot store it
      if (
        !['GET', 'HEAD', 'OPTIONS'].includes(ctx.method) &&
        !SERVER_TO_SERVER.test(ctx.path) &&
        ctx.get('origin') !== origin.origin
      )
        throw new HttpError(403, 'This request came from another site.');
      await next();
      if (ctx.status === 404 && !ctx.body) throw new HttpError(404, 'Not found');
    } catch (e) {
      // The library's name for an old, used or foreign login page.
      const loginExpired = e instanceof Error && e.name === 'SessionNotFound';
      const known =
        e instanceof HttpError
          ? e
          : loginExpired
            ? new HttpError(400, 'This sign-in page is no longer valid. Go back and sign in again.')
            : null;
      if (!known) log.error({ err: e, path: ctx.path }, 'request failed');
      const status = known?.status ?? 500;
      ctx.status = status;
      if (ctx.method === 'GET' && !ctx.path.startsWith('/api/')) {
        ctx.type = 'html';
        ctx.body = errorPage(status, clients, loginExpired);
      } else ctx.body = { error: known?.message ?? 'Something went wrong. Try again in a minute.' };
    }
  };

  const page = (ctx: Context, body: string) => {
    ctx.type = 'html';
    ctx.body = body;
  };

  const routes: [
    method: string,
    path: RegExp,
    (ctx: Context, id: string) => Promise<void> | void,
  ][] = [
    ['GET', /^\/$/, (ctx) => ctx.redirect(clients[0]!.origin)],
    ['GET', /^\/healthz$/, (ctx) => void (ctx.body = 'ok')],
    [
      'GET',
      /^\/readyz$/,
      async (ctx) => {
        const ok = await pool.query('SELECT 1').then(
          () => true,
          () => false,
        );
        ctx.status = ok ? 200 : 503;
        ctx.body = ok ? 'ok' : 'database unreachable';
      },
    ],
    [
      'GET',
      /^\/assets\/([\w.-]+)$/,
      (ctx, name) => {
        const file = assets.get(name);
        if (!file) throw new HttpError(404, 'Not found');
        ctx.set('cache-control', 'public, max-age=31536000, immutable');
        ctx.type = file.type;
        ctx.body = file.body;
      },
    ],
    [
      'GET',
      /^\/avatar\/(0x[0-9a-fA-F]{40})$/,
      async (ctx, address) => {
        // A client's server asks for its visitors. Only who knows its secret may say for whom.
        if (ctx.get('authorization')) requireClient(ctx, clients, 'namesVisitors');
        const visitor = ctx.get('authorization') ? ctx.get('outpost-visitor') : ctx.ip;
        await limit(pool, ctx, 'avatar', 600, isIP(visitor) ? visitor : ctx.ip);
        const image = await profiles.image(readAddress(address));
        if (!image) throw new HttpError(404, 'Not found');
        ctx.set('cache-control', 'public, max-age=3600');
        ctx.set('content-security-policy', "default-src 'none'; sandbox");
        ctx.set('cross-origin-resource-policy', 'cross-origin');
        ctx.type = image.type;
        ctx.body = image.body;
      },
    ],

    // Sign-in, started by a client
    [
      'GET',
      /^\/login\/([\w-]+)$/,
      async (ctx, uid) => {
        const site = clientById((await interaction(ctx, uid)).params.client_id);
        page(ctx, loginPage({ ...wallet, site, action: `/login/${uid}` }));
      },
    ],
    [
      'POST',
      /^\/login\/([\w-]+)\/message$/,
      async (ctx, uid) => {
        await limit(pool, ctx, 'message', 100);
        await interaction(ctx, uid);
        ctx.body = await logins.begin(`login:${uid}`, (await readJson(ctx)).address);
      },
    ],
    [
      'POST',
      /^\/login\/([\w-]+)\/verify$/,
      async (ctx, uid) => {
        await limit(pool, ctx, 'verify', 100);
        await interaction(ctx, uid);
        const { address, kind } = await finishLogin(ctx, `login:${uid}`);
        const next = await provider.interactionResult(
          ctx.req,
          ctx.res,
          { login: { accountId: address, amr: [kind] } },
          { mergeWithLastSubmission: false },
        );
        ctx.body = { next };
      },
    ],

    // Approving a message for another service
    [
      'GET',
      /^\/sign\/([\w-]+)$/,
      async (ctx, id) => {
        const request = await findRequest(id);
        const { accountId } = await provider.Session.get(ctx);
        const o = { ...wallet, request, site: clientById(request.clientId), action: `/sign/${id}` };
        page(
          ctx,
          accountId === request.actor
            ? signPage(o)
            : signLoginPage({ ...o, signedInAs: accountId }),
        );
      },
    ],
    [
      'POST',
      /^\/sign\/([\w-]+)\/message$/,
      async (ctx, id) => {
        await limit(pool, ctx, 'message', 100);
        const { actor } = await findRequest(id);
        if (readAddress((await readJson(ctx)).address) !== actor)
          throw new HttpError(403, `Only ${actor} can sign this.`);
        ctx.body = await logins.begin(`sign:${id}`, actor);
      },
    ],
    [
      'POST',
      /^\/sign\/([\w-]+)\/verify$/,
      async (ctx, id) => {
        await limit(pool, ctx, 'verify', 100);
        await startSession(ctx, await finishLogin(ctx, `sign:${id}`));
        ctx.body = { next: `/sign/${id}` };
      },
    ],
    [
      'POST',
      /^\/sign\/([\w-]+)$/,
      async (ctx, id) => {
        await limit(pool, ctx, 'sign', 100);
        const request = await findRequest(id);
        const { accountId } = await provider.Session.get(ctx);
        if (accountId !== request.actor)
          throw new HttpError(
            403,
            `Only ${request.actor} can sign this. Reload the page to sign in with it.`,
          );
        await signRequests.sign(request, (await readJson(ctx)).signature);
        ctx.body = { next: request.returnUrl };
      },
    ],

    // For the servers of clients that have messages to sign
    [
      'POST',
      /^\/api\/sign-requests$/,
      async (ctx) => {
        const client = requireClient(ctx, clients, 'signs');
        const id = await signRequests.create(client, await readJson(ctx, 16 * 1024));
        ctx.status = 201;
        ctx.body = { id, url: `${origin.origin}/sign/${id}` };
      },
    ],
    [
      'GET',
      /^\/api\/sign-requests\/([\w-]+)$/,
      async (ctx, id) => {
        const client = requireClient(ctx, clients, 'signs');
        const { clientId, actor, signature, signedAt, expiresAt } = await findRequest(id);
        if (clientId !== client.id) throw new HttpError(404, 'Not found');
        ctx.body = { id, actor, signature, signedAt, expiresAt };
      },
    ],
  ];

  /** The login this browser started, and only if it is the one asked for. */
  async function interaction(ctx: Context, uid: string | undefined) {
    const found = await provider.interactionDetails(ctx.req, ctx.res);
    if (found.uid !== uid) throw Object.assign(new Error(), { name: 'SessionNotFound' });
    return found;
  }

  async function finishLogin(ctx: Context, purpose: string): Promise<Signer> {
    const { nonce, signature } = await readJson(ctx);
    const signer = await logins.finish(purpose, nonce, signature);
    await profiles.prepare(signer.address);
    log.info({ kind: signer.kind }, 'signed in');
    return signer;
  }

  /** A login that no other site asked for: the sign page only needs to know who is there. */
  async function startSession(ctx: Context, { address, kind }: Signer): Promise<void> {
    const old = await provider.Session.get(ctx);
    if (old.accountId) await old.destroy();
    const session = new provider.Session();
    session.loginAccount({ accountId: address, amr: [kind] });
    const seconds = sessionSeconds(session);
    await session.save(seconds);
    ctx.cookies.set(provider.cookieName('session'), session.id, {
      ...cookie,
      maxAge: seconds * 1000,
    });
  }

  async function findRequest(id: string): Promise<SignRequest> {
    const request = await signRequests.find(id);
    if (!request || !clientById(request.clientId)) throw new HttpError(404, 'Not found');
    return request;
  }

  const route: Middleware = async (ctx, next) => {
    const wanted = ctx.method === 'HEAD' ? 'GET' : ctx.method;
    for (const [method, path, handle] of routes) {
      const match = method === wanted && ctx.path.match(path);
      if (match) return handle(ctx, match[1] ?? '');
    }
    // The library ignores upper and lower case and a slash at the end. Each of these can store a new row.
    if (/^\/(auth|session)(\/|$)/i.test(ctx.path)) await limit(pool, ctx, 'start', 600);
    // Another subdomain can set the cookie that continues a login, and so sign people in as someone else.
    // It cannot set the __Host- cookie, so both must name the same login.
    if (/^\/auth\/[^/]+\/?$/i.test(ctx.path))
      await interaction(ctx, ctx.cookies.get(provider.cookieName('resume')));
    await next();
  };

  provider.proxy = true; // reads the headers that `handler` sets below
  provider.maxIpsCount = trustedProxies;
  provider.on('server_error', (ctx, err) => log.error({ err, path: ctx.path }, 'login failed'));
  provider.on('error', (err) => log.error({ err }, 'response failed'));
  provider.use(frame);
  provider.use(route);
  const callback = provider.callback();

  async function clean(): Promise<void> {
    await pool.query(`DELETE FROM oidc_payloads WHERE expires_at < now()`);
    await pool.query(`DELETE FROM login_nonces WHERE expires_at < now()`);
    await pool.query(`DELETE FROM sign_requests WHERE expires_at < now() - interval '1 day'`);
    await pool.query(`DELETE FROM rate_counters WHERE window_start < now() - interval '1 hour'`);
  }
  const cleaner = setInterval(
    () => void clean().catch((err) => log.warn({ err }, 'cleaning failed')),
    CLEAN_EVERY_MS,
  ).unref();

  return {
    handler(req, res) {
      // The public address is a setting. What a caller or proxy says about it does not count.
      req.headers['x-forwarded-proto'] = 'https';
      req.headers['x-forwarded-host'] = origin.host;
      if (!trustedProxies) delete req.headers['x-forwarded-for'];
      callback(req, res);
    },
    async close() {
      clearInterval(cleaner);
      await pool.end();
    },
  };
}

/** The client whose secret came with the request, if it has this right. */
function requireClient(
  ctx: Context,
  clients: ClientInfo[],
  right: keyof Pick<Client, 'signs' | 'namesVisitors'>,
): ClientInfo {
  const [scheme, value = ''] = ctx.get('authorization').split(' ');
  const given = Buffer.from(value, 'base64').toString();
  const client = clients.find((c) => given.startsWith(`${c.id}:`));
  const hash = (text: string) => createHash('sha256').update(text).digest();
  if (
    scheme?.toLowerCase() !== 'basic' ||
    !client ||
    !timingSafeEqual(hash(given), hash(`${client.id}:${client.secret}`)) ||
    !client[right]
  )
    throw new HttpError(401, 'Unknown client');
  return client;
}

/** Everything comes from this host. WalletConnect adds its relay, and a hidden frame that proves our address to wallets. */
function contentPolicy(clients: ClientInfo[], walletConnect: boolean): string {
  return [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self'",
    "font-src 'self'",
    "img-src 'self' data:",
    `connect-src 'self'${walletConnect ? ' https://*.walletconnect.org wss://*.walletconnect.org' : ''}`,
    ...(walletConnect ? ['frame-src https://verify.walletconnect.org'] : []),
    // Signing out ends with a redirect to the site.
    `form-action 'self' ${clients.map((c) => c.origin).join(' ')}`,
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join('; ');
}
