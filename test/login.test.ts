import * as oidc from 'openid-client';
import { parseSiweMessage } from 'viem/siwe';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  type Auth,
  basic,
  createBrowser,
  login,
  openLogin,
  startAuth,
  startLogin,
} from './harness.ts';

const DAY = 86_400;
let auth: Auth;
const ens = {
  name: async () => 'alice.eth',
  avatar: async () => 'https://pictures.test/alice.png',
};
beforeAll(async () => {
  auth = await startAuth({
    ens,
    fetchImage: async () => ({ body: Buffer.from('picture'), type: 'image/png' }),
  });
});
afterAll(() => auth.stop());

const browser = () => createBrowser(auth.origin);
const alice = () => auth.chain.wallet(1);
const bob = () => auth.chain.wallet(2);

describe('login', () => {
  it('works for a normal wallet and says who it is, nothing more', async () => {
    const tokens = await login(auth, browser(), alice());
    expect(tokens.claims()).toMatchObject({
      iss: auth.origin,
      aud: 'outpost-wiki',
      sub: alice().address,
      preferred_username: 'alice.eth',
    });
    expect(tokens.claims()).not.toHaveProperty('email');
    const user = await oidc.fetchUserInfo(auth.client, tokens.access_token, alice().address);
    expect(user).toEqual({
      sub: alice().address,
      preferred_username: 'alice.eth',
      picture: `${auth.origin}/avatar/${alice().address}`,
    });
    expect(tokens.expiresIn()).toBeGreaterThan(30 * DAY - 60);
  });

  it('works for a contract wallet, for a day', async () => {
    const wallet = await auth.chain.contractWallet(auth.chain.wallet(3));
    const tokens = await login(auth, browser(), wallet);
    expect(tokens.claims()!.sub).toBe(wallet.address);
    expect(tokens.expiresIn()).toBeLessThanOrEqual(DAY);
    const { rows } = await auth.db.query(
      `SELECT extract(epoch FROM expires_at - now())::int AS left FROM oidc_payloads
       WHERE model = 'Session' AND payload->>'accountId' = $1`,
      [wallet.address],
    );
    expect(rows[0].left).toBeGreaterThan(DAY - 60);
    expect(rows[0].left).toBeLessThanOrEqual(DAY);
  });

  it('works for a contract wallet that is not deployed yet', async () => {
    const wallet = await auth.chain.undeployedContractWallet(auth.chain.wallet(4));
    expect((await login(auth, browser(), wallet)).claims()!.sub).toBe(wallet.address);
  });

  it('needs no second signature while the login lasts', async () => {
    const b = browser();
    await login(auth, b, alice());
    const { url, finish } = await startLogin(auth);
    const callback = (await b.get(url)).headers.get('location')!;
    expect((await finish(callback)).claims()!.sub).toBe(alice().address);
  });

  it('writes a complete standard message itself', async () => {
    const { message } = await openLogin(auth, browser(), alice().address.toLowerCase());
    const parsed = parseSiweMessage(message);
    expect(parsed).toMatchObject({
      address: alice().address,
      domain: new URL(auth.origin).host,
      uri: auth.origin,
      chainId: 31337,
      version: '1',
    });
    expect(parsed.expirationTime!.getTime() - parsed.issuedAt!.getTime()).toBe(300_000);
  });
});

describe('a login is refused', () => {
  const refused = async (sign: (message: string) => Promise<string>, before = async () => {}) => {
    const { message, verify } = await openLogin(auth, browser(), alice().address);
    const signature = await sign(message);
    await before();
    const res = await verify(signature);
    return { status: res.status, ...((await res.json()) as { error?: string; next?: string }) };
  };
  const altered = (from: string | RegExp, to: string) => (message: string) => {
    const other = message.replace(from, to);
    expect(other).not.toBe(message);
    return alice().signMessage({ message: other });
  };

  it('when the message was signed for another site', async () => {
    const r = await refused(altered(/^\S+/, 'evil.example'));
    expect(r).toMatchObject({ status: 400, error: expect.stringContaining('does not match') });
    expect(r.next).toBeUndefined();
  });
  it('when the message was signed for another chain', async () =>
    expect(await refused(altered('Chain ID: 31337', 'Chain ID: 1'))).toMatchObject({
      status: 400,
    }));
  it('when another wallet signed', async () =>
    expect(await refused((message) => bob().signMessage({ message }))).toMatchObject({
      status: 400,
    }));
  it('when the message has expired', async () =>
    expect(
      await refused(
        (message) => alice().signMessage({ message }),
        async () => void (await auth.db.query(`UPDATE login_nonces SET expires_at = now()`)),
      ),
    ).toMatchObject({ status: 400, error: expect.stringContaining('expired') }));
  it('when the signature is far too long', async () =>
    expect(await refused(async () => `0x${'00'.repeat(17_000)}`)).toMatchObject({ status: 400 }));

  it('when a signature is used a second time', async () => {
    const b = browser();
    const { message, verify, page, nonce } = await openLogin(auth, b, alice().address);
    const signature = await alice().signMessage({ message });
    const answers = await Promise.all([verify(signature), verify(signature)]);
    expect(answers.map((r) => r.status).sort()).toEqual([200, 400]);
    expect((await b.post(`${page}/verify`, { nonce, signature })).status).toBe(400);
  });

  it('when another browser finishes it', async () => {
    const { page } = await openLogin(auth, browser(), alice().address);
    const stranger = browser();
    expect((await stranger.get(page)).status).toBe(400);
    expect((await stranger.post(`${page}/message`, { address: alice().address })).status).toBe(400);
    await openLogin(auth, stranger, alice().address);
    expect((await stranger.post(`${page}/message`, { address: alice().address })).status).toBe(400);
  });

  it.each([false, true])(
    'when another subdomain planted the cookie of a foreign login (signed in before: %s)',
    async (signedIn) => {
      const attacker = browser();
      const { message, verify } = await openLogin(auth, attacker, bob().address);
      const signature = await bob().signMessage({ message });
      const { next } = (await (await verify(signature)).json()) as { next: string };
      const victim = browser();
      if (signedIn) await login(auth, victim, alice());
      for (const name of ['__Secure-auth-resume', '__Secure-auth-resume.sig'])
        victim.jar.set(name, { ...attacker.jar.get(name)!, path: '/' });
      expect((await victim.get(next)).status).toBe(400);
      const { url, finish } = await startLogin(auth);
      const then = (await victim.get(url)).headers.get('location')!;
      if (signedIn) expect((await finish(then)).claims()!.sub).toBe(alice().address);
      else expect(then).toMatch(/^\/login\//);
    },
  );

  it('without guessing when the chain cannot be asked', async () => {
    const wallet = await auth.chain.contractWallet(auth.chain.wallet(5));
    const { message, verify } = await openLogin(auth, browser(), wallet.address);
    const signature = await wallet.signMessage({ message });
    auth.chain.breakRpc(true);
    const res = await verify(signature).finally(() => auth.chain.breakRpc(false));
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toContain('could not check');
    // The message was not used up, so trying again is enough.
    expect((await verify(signature)).status).toBe(200);
  });
});

describe('clients', () => {
  const rejected = async (extra: Record<string, string>, drop?: string) => {
    const url = new URL((await startLogin(auth, extra)).url);
    if (drop) url.searchParams.delete(drop);
    return browser().get(url.href);
  };
  it('can only return to their registered address', async () => {
    const res = await rejected({ redirect_uri: `${auth.wikiOrigin}/auth/callback/x` });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('This did not work');
  });
  it('must use PKCE', async () => {
    const res = await rejected({}, 'code_challenge');
    expect(res.headers.get('location')).toContain('error=invalid_request');
  });
  it('cannot use a code twice, and trying ends the first token', async () => {
    const { message, verify, finish } = await openLogin(auth, browser2, alice().address);
    const { next } = (await (await verify(await alice().signMessage({ message }))).json()) as {
      next: string;
    };
    const callback = (await browser2.get(next)).headers.get('location')!;
    const tokens = await finish(callback);
    await expect(finish(callback)).rejects.toThrow();
    await expect(
      oidc.fetchUserInfo(auth.client, tokens.access_token, alice().address),
    ).rejects.toThrow();
  });
  let browser2: ReturnType<typeof browser>;
  beforeAll(() => void (browser2 = browser()));
});

describe('sessions', () => {
  const asks = (token: string) =>
    fetch(`${auth.origin}/me`, { headers: { authorization: `Bearer ${token}` } }).then(
      (r) => r.status,
    );

  it('end on sign-out, and the token with them', async () => {
    const b = browser();
    const tokens = await login(auth, b, alice());
    expect(await asks(tokens.access_token)).toBe(200);
    const url = oidc.buildEndSessionUrl(auth.client, {
      id_token_hint: tokens.id_token!,
      post_logout_redirect_uri: `${auth.wikiOrigin}/`,
    });
    const page = await (await b.get(url.href)).text();
    expect(page).toContain('Sign out?');
    expect(await asks(tokens.access_token)).toBe(200); // only a click signs out
    const xsrf = page.match(/name="xsrf" value="(\w+)"/)![1]!;
    const done = await b.form('/session/end/confirm', { xsrf, logout: 'yes' });
    expect(done.headers.get('location')).toBe(`${auth.wikiOrigin}/`);
    expect(await asks(tokens.access_token)).toBe(401);
    const again = await b.get((await startLogin(auth)).url);
    expect(again.headers.get('location')).toMatch(/^\/login\//);
  });

  it('end when they were idle for too long, and use keeps them', async () => {
    const tokens = await login(auth, browser(), bob());
    const session = `model = 'Session' AND payload->>'accountId' = '${bob().address}'`;
    const left = async () =>
      (
        await auth.db.query(
          `SELECT extract(epoch FROM expires_at - now())::int AS s FROM oidc_payloads WHERE ${session}`,
        )
      ).rows[0].s;
    expect(await left()).toBeGreaterThan(14 * DAY - 60);
    await auth.db.query(
      `UPDATE oidc_payloads SET expires_at = now() + interval '1 hour' WHERE ${session}`,
    );
    expect(await asks(tokens.access_token)).toBe(200);
    expect(await left()).toBeGreaterThan(14 * DAY - 60);
    // 30 days after the login nothing helps.
    await auth.db.query(
      `UPDATE oidc_payloads SET payload = jsonb_set(payload, '{loginTs}', to_jsonb(extract(epoch FROM now())::int - 30 * 86400 + 60)) WHERE ${session}`,
    );
    expect(await asks(tokens.access_token)).toBe(200);
    expect(await left()).toBeLessThanOrEqual(62);
    await auth.db.query(`UPDATE oidc_payloads SET expires_at = now() WHERE ${session}`);
    expect(await asks(tokens.access_token)).toBe(401);
  });
});

describe('the pages', () => {
  it('cannot be framed, cached or posted to from elsewhere', async () => {
    const b = browser();
    const { page, message, nonce } = await openLogin(auth, b, alice().address);
    const { headers } = await b.get(page);
    expect(headers.get('cache-control')).toBe('no-store');
    expect(headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(headers.get('content-security-policy')).not.toContain('unsafe');
    const signature = await alice().signMessage({ message });
    for (const origin of ['https://evil.example', auth.wikiOrigin, 'null', ''])
      expect((await b.post(`${page}/verify`, { nonce, signature }, { origin })).status).toBe(403);
  });

  it('use cookies that only this host can set and read', async () => {
    const res = await fetch((await startLogin(auth)).url, { redirect: 'manual' });
    const cookies = res.headers.getSetCookie();
    expect(cookies.length).toBeGreaterThan(0);
    for (const c of cookies) {
      expect(c).toMatch(/^__(Host|Secure)-/);
      expect(c).toMatch(/; secure/i);
      expect(c).toMatch(/; httponly/i);
      expect(c).not.toMatch(/; domain/i);
    }
  });

  it('refuse a body that is too large', async () => {
    const { page } = await openLogin(auth, browser(), alice().address);
    const res = await fetch(`${auth.origin}${page}/message`, {
      method: 'POST',
      headers: { origin: auth.origin, 'content-type': 'application/json' },
      body: 'x'.repeat(100_000),
    });
    expect(res.status).toBe(400); // no cookie: refused before the body is read
    const b = browser();
    const own = await openLogin(auth, b, alice().address);
    expect((await b.post(`${own.page}/message`, { address: 'x'.repeat(100_000) })).status).toBe(
      413,
    );
  });

  it('call text that cannot be stored a bad request, not a failure of ours', async () => {
    const b = browser();
    const { page } = await openLogin(auth, b, alice().address);
    const { url } = await startLogin(auth);
    for (const res of [
      await b.post(`${page}/verify`, { nonce: '\0', signature: '0x00' }),
      await b.get(`${url}&login_hint=%00`),
      await b.get('/session/end?state=%00&client_id=outpost-wiki'),
      await fetch(`${auth.origin}/token`, {
        method: 'POST',
        headers: { authorization: basic('%00', 'x') },
        body: new URLSearchParams({ grant_type: 'authorization_code', code: 'x' }),
      }),
    ])
      expect([400, 401]).toContain(res.status);
  });

  it('show pictures from here, only for people who signed in', async () => {
    await login(auth, browser(), alice());
    const res = await fetch(`${auth.origin}/avatar/${alice().address}`);
    expect(res.headers.get('content-type')).toBe('image/png');
    expect(await res.text()).toBe('picture');
    expect((await fetch(`${auth.origin}/avatar/${auth.chain.wallet(9).address}`)).status).toBe(404);
  });

  it('answer health checks', async () => {
    for (const path of ['healthz', 'readyz'])
      expect((await fetch(`${auth.origin}/${path}`)).status).toBe(200);
  });
});
