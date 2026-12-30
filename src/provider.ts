import type pg from 'pg';
import { type Context, interactionPolicy, Provider, type Session } from 'oidc-provider';
import { createAdapter, extendSession } from './adapter.ts';
import type { Config } from './config.ts';
import { errorPage, signedOutPage, signOutPage } from './pages.ts';
import type { createProfiles } from './profiles.ts';

const HOUR = 3600;
const DAY = 24 * HOUR;
const IDLE = 14 * DAY;
const LONGEST = 30 * DAY;

export const cookie = { path: '/', httpOnly: true, secure: true, sameSite: 'lax' } as const;

/** Seconds until a login ends whatever happens. What a contract wallet accepts can change, so it gets a day. */
function secondsLeft(loginTs: number, amr: string[] = []): number {
  const life = amr.includes('contract') ? DAY : LONGEST;
  return Math.max(1, loginTs + life - Math.floor(Date.now() / 1000));
}

export function sessionSeconds({ accountId, loginTs, amr }: Session): number {
  return accountId && loginTs ? Math.min(IDLE, secondsLeft(loginTs, amr)) : HOUR;
}

export function createProvider(o: {
  config: Config;
  pool: pg.Pool;
  profiles: ReturnType<typeof createProfiles>;
}): Provider {
  const { config, pool, profiles } = o;
  const { clients } = config;
  const origin = new URL(config.AUTH_ORIGIN).origin;
  const policy = interactionPolicy.base();
  policy.remove('consent'); // all clients are our own

  const provider = new Provider(origin, {
    adapter: createAdapter(pool),
    jwks: JSON.parse(config.AUTH_SIGNING_KEYS),
    clients: clients.map((c) => ({
      client_id: c.id,
      client_name: c.name,
      client_secret: c.secret,
      redirect_uris: [c.origin + c.callback],
      post_logout_redirect_uris: [`${c.origin}/`],
      grant_types: ['authorization_code'],
      response_types: ['code'],
      token_endpoint_auth_method: 'client_secret_basic',
    })),
    clientAuthMethods: ['client_secret_basic'],
    responseTypes: ['code'],
    pkce: { required: () => true },
    scopes: ['openid'],
    claims: { openid: ['sub'], profile: ['name', 'preferred_username', 'picture'] },
    conformIdTokenClaims: false, // the wiki reads the name from the ID token
    allowOmittingSingleRegisteredRedirectUri: false,
    clientBasedCORS: () => false,
    features: {
      devInteractions: { enabled: false },
      dPoP: { enabled: false },
      pushedAuthorizationRequests: { enabled: false },
      resourceIndicators: { enabled: false },
      rpInitiatedLogout: {
        enabled: true,
        logoutSource: (ctx: Context, form: string) => {
          ctx.body = signOutPage(form, ctx.oidc.client?.clientName);
        },
        postLogoutSuccessSource: (ctx: Context) => {
          ctx.body = signedOutPage(clients);
        },
      },
    },
    cookies: {
      keys: config.AUTH_COOKIE_KEYS,
      names: {
        session: '__Host-auth',
        interaction: '__Host-auth-login',
        resume: '__Secure-auth-resume', // the library limits it to one path, which __Host- forbids
      },
      long: cookie,
      short: cookie,
    },
    ttl: {
      Session: (_ctx: Context, session: Session) => sessionSeconds(session),
      Interaction: HOUR,
      AuthorizationCode: 60,
      IdToken: HOUR,
      Grant: LONGEST,
      // As long as the login. The token also stops working when the session ends, see expiresWithSession.
      AccessToken: (ctx: Context) => {
        const code = ctx.oidc.entities.AuthorizationCode!;
        return secondsLeft(code.authTime, code.amr);
      },
    },
    expiresWithSession: () => true,
    interactions: { policy, url: (_ctx: Context, i: { uid: string }) => `/login/${i.uid}` },

    async loadExistingGrant(ctx: Context) {
      const { clientId } = ctx.oidc.client!;
      const { accountId } = ctx.oidc.session!;
      const known = ctx.oidc.session!.grantIdFor(clientId);
      const grant =
        (known && (await provider.Grant.find(known))) ||
        new provider.Grant({ accountId: accountId!, clientId });
      grant.addOIDCScope('openid profile');
      await grant.save();
      return grant;
    },

    async findAccount(ctx: Context, sub: string, token?: { sessionUid?: string }) {
      // A client asking about its user means the user is active there.
      if (ctx.oidc.route === 'userinfo' && token?.sessionUid) {
        const session = await provider.Session.findByUid(token.sessionUid);
        if (session) await extendSession(pool, session.uid, sessionSeconds(session));
      }
      return {
        accountId: sub,
        async claims() {
          const { name, ens, picture } = await profiles.read(sub);
          return {
            sub,
            ...(name ? { name } : {}),
            ...(ens ? { preferred_username: ens } : {}),
            ...(picture ? { picture: `${origin}/avatar/${sub}` } : {}),
          };
        },
      };
    },

    renderError(ctx: Context, _out: unknown, error: Error) {
      ctx.type = 'html';
      ctx.body = errorPage(ctx.status, clients, error.name === 'SessionNotFound');
    },
  });
  return provider;
}
