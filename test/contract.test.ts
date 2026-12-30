import { decodeProtectedHeader } from 'jose';
import { hashTypedData, type TypedDataDefinition } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import contract from '../contracts/outpost-wiki.json' with { type: 'json' };
import { type Auth, createBrowser, login, startAuth, WIKI } from './harness.ts';

// What the wiki relies on, as docs/contract.md and the file say. The wiki tests its side against the same file.
let auth: Auth;
beforeAll(async () => {
  auth = await startAuth({
    ens: { name: async () => 'alice.eth', avatar: async () => 'https://pictures.test/alice.png' },
    fetchImage: async () => ({ body: Buffer.from('picture'), type: 'image/png' }),
  });
});
afterAll(() => auth.stop());
const alice = () => auth.chain.wallet(1);
/** The file with the addresses of this test. */
const here = <T>(part: T): T =>
  JSON.parse(
    JSON.stringify(part)
      .replaceAll(contract.auth, auth.origin)
      .replaceAll(contract.wiki, auth.wikiOrigin),
  );
const { client, signRequests, pictures } = contract;

it('is found where the wiki and the forum look for it', async () => {
  const { path, ...expected } = here(contract.discovery);
  const found = await (await fetch(auth.origin + path)).json();
  expect(found).toMatchObject(expected);
  expect(found.token_endpoint_auth_methods_supported).toContain(client.tokenAuthMethod);
  // Built into the forum's plugin
  const forum = new URLSearchParams({
    client_id: 'outpost-forum',
    redirect_uri: 'https://forum.test/auth/siwe/callback',
    response_type: 'code',
    scope: 'openid profile',
    code_challenge: 'c'.repeat(43),
    code_challenge_method: 'S256',
  });
  const start = await fetch(`${auth.origin}/auth?${forum}`, { redirect: 'manual' });
  expect(start.headers.get('location')).toMatch(/^\/login\//);
  expect((await fetch(`${auth.origin}/token`, { method: 'POST' })).status).toBe(400);
  expect(await (await fetch(`${auth.origin}/jwks`)).json()).toHaveProperty('keys');
});

it('signs in, answers about the login, and signs out without a hint', async () => {
  const b = createBrowser(auth.origin);
  const tokens = await login(auth, b, alice());
  expect(tokens.claims()).toMatchObject({ aud: client.id, sub: alice().address });
  expect(decodeProtectedHeader(tokens.id_token!).alg).toBe(client.idTokenAlg);
  const me = () =>
    fetch(here(contract.discovery.userinfo_endpoint), {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
  const known = await me();
  expect(known.status).toBe(200);
  expect(await known.json()).toMatchObject({ sub: alice().address });

  const after = auth.wikiOrigin + client.afterSignOut;
  const query = new URLSearchParams({ client_id: client.id, post_logout_redirect_uri: after });
  const page = await (await b.get(`/session/end?${query}`)).text();
  const xsrf = page.match(/name="xsrf" value="(\w+)"/)![1]!;
  const done = await b.form('/session/end/confirm', { xsrf, logout: 'yes' });
  expect(done.headers.get('location')).toBe(after);
  const ended = await me();
  expect(ended.status).toBe(401);
  expect(ended.headers.get('www-authenticate')).toMatch(/^Bearer/);
});

describe('sign requests', () => {
  it.each(Object.entries(contract.messages))('take %s', async (type, { typedData, hash }) => {
    const data = typedData as unknown as TypedDataDefinition;
    expect(data.primaryType).toBe(type);
    expect(hashTypedData(data)).toBe(hash);
    const request = here({
      ...signRequests.request,
      typedData,
      expiresAt: new Date(Date.now() + 900_000).toISOString(),
    });
    const headers = { authorization: WIKI, 'content-type': 'application/json' };
    const url = auth.origin + signRequests.path;
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(request) });
    expect(res.status).toBe(signRequests.created.status);
    const created = (await res.json()) as { id: string; url: string };
    expect(Object.keys(created)).toEqual(signRequests.created.fields);
    expect(created.url).toBe(here(signRequests.created.url).replace('<id>', created.id));

    const collect = async () => {
      const answer = await fetch(`${url}/${created.id}`, { headers });
      expect(answer.status).toBe(signRequests.collected.status);
      const body = await answer.json();
      expect(Object.keys(body)).toEqual(signRequests.collected.fields);
      return body;
    };
    const { id } = created;
    const { actor, expiresAt } = request;
    expect(await collect()).toEqual({ id, actor, expiresAt, signature: null, signedAt: null });

    const b = createBrowser(auth.origin);
    await login(auth, b, alice());
    const signature = await alice().signTypedData(data);
    const signed = await b.post(`/sign/${id}`, { signature });
    expect(await signed.json()).toEqual({ next: request.returnUrl });
    expect(await collect()).toMatchObject({ signature, signedAt: expect.any(String) });
  });
});

it('gives pictures, and counts them for each visitor the wiki names', async () => {
  await login(auth, createBrowser(auth.origin), alice());
  const url = auth.origin + pictures.path.replace('<address>', alice().address);
  const ask = (visitor: string) =>
    fetch(url, { headers: { authorization: WIKI, [pictures.visitorHeader]: visitor } });
  expect((await ask('192.0.2.1')).status).toBe(200);
  await auth.db.query('UPDATE rate_counters SET count = $1 WHERE bucket = $2', [
    pictures.perVisitor - 1,
    'avatar:192.0.2.1',
  ]);
  expect((await ask('192.0.2.1')).status).toBe(200);
  expect((await ask('192.0.2.1')).status).toBe(429);
  const other = await ask('192.0.2.2');
  expect(other.status).toBe(200);
  expect(other.headers.get('content-type')).toBe('image/png');
  expect(await other.text()).toBe('picture');
});
