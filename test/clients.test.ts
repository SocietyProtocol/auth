import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type Client, CLIENTS } from '../src/clients/index.ts';
import { type Auth, basic, FORUM, startAuth, WIKI } from './harness.ts';

describe('the list of clients', () => {
  it('has nothing twice', () => {
    for (const field of ['id', 'setting'] as const)
      expect(new Set(CLIENTS.map((c) => c[field])).size).toBe(CLIENTS.length);
    for (const c of CLIENTS) {
      expect(c.callback).toMatch(/^\//);
      expect(c.id).toMatch(/^[a-z][a-z0-9-]*$/); // no ":", which ends the name in the Basic header
      expect(c.setting).toMatch(/^[A-Z][A-Z0-9_]*$/);
    }
  });
  it('keeps what the wiki and the forum rely on', () => {
    expect(CLIENTS.slice(0, 2)).toMatchObject([
      {
        id: 'outpost-wiki',
        name: 'Outpost Wiki',
        setting: 'WIKI',
        callback: '/auth/callback',
        required: true,
        namesVisitors: true,
        signs: { domain: { name: 'Society Protocol Wiki', version: '1' } },
      },
      {
        id: 'outpost-forum',
        name: 'Outpost Forum',
        setting: 'FORUM',
        callback: '/auth/siwe/callback',
      },
    ]);
    expect(Object.keys(CLIENTS[0]!.signs!.messages)).toEqual([
      'SubmitProposal',
      'MergeProposal',
      'AdminAction',
    ]);
    // The forum may do nothing but sign people in.
    expect(CLIENTS[1]).not.toHaveProperty('signs');
    expect(CLIENTS[1]).not.toHaveProperty('namesVisitors');
  });
});

describe('a third client', () => {
  const shop: Client = {
    id: 'example-shop',
    name: 'Example Shop',
    setting: 'SHOP',
    callback: '/done',
    signs: {
      domain: { name: 'Example Shop', version: '1' },
      messages: { Order: [{ name: 'item', type: 'string' }] },
    },
  };
  const origins = { shop: 'https://shop.test', wiki: '' };
  const secret = 'local-only-shop-secret-0123456789abcdef';
  const SHOP = basic(shop.id, secret);
  let auth: Auth;
  beforeAll(async () => {
    const settings = { SHOP_ORIGIN: origins.shop, SHOP_CLIENT_SECRET: secret };
    auth = await startAuth({}, settings, [...CLIENTS, shop]);
    origins.wiki = auth.wikiOrigin;
  });
  afterAll(() => auth.stop());

  const order = {
    domain: { name: 'Example Shop', version: '1', chainId: 31337 },
    types: { Order: [{ name: 'item', type: 'string' }] },
    primaryType: 'Order',
    message: { item: 'Lamp oil' },
  };
  const action = {
    domain: { name: 'Society Protocol Wiki', version: '1', chainId: 31337 },
    types: { AdminAction: CLIENTS[0]!.signs!.messages.AdminAction },
    primaryType: 'AdminAction',
    message: { action: 'x', details: 'x', nonce: `0x${'1'.repeat(64)}`, expiry: 1_900_000_000 },
  };
  const ask = (authorization: string, typedData: object, origin: string, n = 1) =>
    fetch(`${auth.origin}/api/sign-requests`, {
      method: 'POST',
      headers: { authorization, 'content-type': 'application/json' },
      body: JSON.stringify({
        actor: auth.chain.wallet(n).address,
        typedData,
        summary: { title: 'Example', lines: [] },
        returnUrl: `${origin}/back`,
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }),
    });
  const read = async (authorization: string, id: string) =>
    (await fetch(`${auth.origin}/api/sign-requests/${id}`, { headers: { authorization } })).status;
  const created = async (res: Response) => {
    expect(res.status).toBe(201);
    return ((await res.json()) as { id: string }).id;
  };

  it('signs people in at its own address', async () => {
    const start = (redirect_uri: string) =>
      fetch(
        `${auth.origin}/auth?${new URLSearchParams({
          client_id: shop.id,
          redirect_uri,
          response_type: 'code',
          scope: 'openid profile',
          code_challenge: 'c'.repeat(43),
          code_challenge_method: 'S256',
        })}`,
        { redirect: 'manual' },
      );
    const own = await start(`${origins.shop}/done`);
    expect(own.headers.get('location')).toMatch(/^\/login\//);
    expect((await start(`${origins.wiki}/auth/callback`)).status).toBe(400);
  });

  it('may ask only for its own messages, and only for its own site', async () => {
    await created(await ask(SHOP, order, origins.shop));
    expect((await ask(SHOP, action, origins.shop)).status).toBe(400);
    expect((await ask(SHOP, order, origins.wiki)).status).toBe(400);
    expect((await ask(WIKI, order, origins.wiki)).status).toBe(400);
  });

  it('cannot read a request of the wiki, nor the wiki one of its own', async () => {
    const wikis = await created(await ask(WIKI, action, origins.wiki));
    const own = await created(await ask(SHOP, order, origins.shop));
    expect([await read(WIKI, wikis), await read(SHOP, wikis)]).toEqual([200, 404]);
    expect([await read(SHOP, own), await read(WIKI, own)]).toEqual([200, 404]);
  });

  it('has only the rights in its entry', async () => {
    const picture = await fetch(`${auth.origin}/avatar/${auth.chain.wallet(1).address}`, {
      headers: { authorization: SHOP, 'outpost-visitor': '192.0.2.1' },
    });
    expect(picture.status).toBe(401);
    expect((await ask(FORUM, order, 'https://forum.test')).status).toBe(401);
    const wrong = [
      basic(shop.id, 'local-only-wiki-secret-0123456789abcdef'),
      basic(shop.id, ''),
      basic('outpost-wiki', secret),
      basic('unknown', secret),
    ];
    for (const authorization of wrong)
      expect((await ask(authorization, order, origins.shop)).status).toBe(401);
  });

  it('cannot use up the tries of a wallet at the wiki', async () => {
    const answers = await Promise.all(
      Array.from({ length: 61 }, () => ask(SHOP, order, origins.shop, 2)),
    );
    expect(answers.filter((r) => r.status === 429).length).toBe(1);
    await created(await ask(WIKI, action, origins.wiki, 2));
  });
});
