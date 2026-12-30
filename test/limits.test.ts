import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { setTimeout as sleep } from 'node:timers/promises';
import * as oidc from 'openid-client';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { ipBucket } from '../src/http.ts';
import {
  type Auth,
  createBrowser,
  FORUM,
  login,
  openLogin,
  startAuth,
  startLogin,
  WIKI,
} from './harness.ts';

let auth: Auth;
let user: object | null = null;
const asked: { token?: string; body: { operationName: string; variables: object } }[] = [];
const gateway = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  asked.push({
    token: req.headers.authorization,
    body: JSON.parse(Buffer.concat(chunks).toString()),
  });
  res.end(JSON.stringify({ data: { users: user ? [user] : [] } }));
});
beforeAll(async () => {
  await new Promise<void>((r) => gateway.listen(0, '127.0.0.1', r));
  auth = await startAuth(
    {
      trustedProxies: 1,
      // As slow as a lookup that never answers in time.
      ens: { name: () => sleep(3000, 'slow.eth'), avatar: () => sleep(3000, null) },
    },
    {
      PROFILE_GATEWAY_URL: `http://127.0.0.1:${(gateway.address() as AddressInfo).port}/graphql`,
      PROFILE_GATEWAY_TOKEN: 'local-only-gateway',
    },
  );
});
afterAll(async () => {
  await auth.stop();
  gateway.close();
});
const alice = () => auth.chain.wallet(1);

describe('limits', () => {
  it('count per address, as our own proxy reports it', async () => {
    const b = createBrowser(auth.origin);
    const { page } = await openLogin(auth, b, alice().address);
    const from = (ip: string) =>
      b.post(`${page}/message`, { address: alice().address }, { 'x-forwarded-for': ip });
    await auth.db.query('DELETE FROM rate_counters');
    // Only the last entry comes from our proxy; the ones before are whatever the caller wrote.
    const tries = await Promise.all(
      Array.from({ length: 101 }, (_, i) => from(`10.0.0.${i}, 198.51.100.7`)),
    );
    expect(tries.filter((r) => r.status === 429).length).toBe(1);
    expect((await from('198.51.100.8')).status).toBe(200);
    const blocked = await from('198.51.100.7');
    expect(((await blocked.json()) as { error: string }).error).toContain('Wait ten minutes');
  });

  it('count a page however its address is written', async () => {
    await auth.db.query('DELETE FROM rate_counters');
    const { search } = new URL((await startLogin(auth)).url);
    const paths = ['/auth', '/AUTH', '/auth/', '/auth/old/', '/session/end', '/Session/End/'];
    for (const path of paths) await createBrowser(auth.origin).get(path + search);
    const { rows } = await auth.db.query(
      `SELECT count FROM rate_counters WHERE bucket ~ '^start:'`,
    );
    expect(rows).toEqual([{ count: paths.length }]);
  });

  it('count for each visitor of the wiki, but only when the wiki itself names them', async () => {
    await auth.db.query('DELETE FROM rate_counters');
    const ask = async (headers: Record<string, string>) =>
      (
        await fetch(`${auth.origin}/avatar/${alice().address}`, {
          // The address of the wiki's server, as Cloudflare adds it
          headers: { 'x-forwarded-for': '198.51.100.9', ...headers },
        })
      ).status;
    expect(await ask({ authorization: WIKI, 'outpost-visitor': '192.0.2.1' })).toBe(404);
    expect(await ask({ authorization: WIKI, 'outpost-visitor': 'nonsense' })).toBe(404);
    expect(await ask({ 'outpost-visitor': '192.0.2.2' })).toBe(404);
    for (const authorization of ['Basic x', FORUM])
      expect(await ask({ authorization, 'outpost-visitor': '192.0.2.3' })).toBe(401);
    const { rows } = await auth.db.query('SELECT bucket, count FROM rate_counters ORDER BY bucket');
    expect(rows).toEqual([
      { bucket: 'avatar:192.0.2.1', count: 1 },
      { bucket: 'avatar:198.51.100.9', count: 2 },
    ]);
  });

  it('treat one IPv6 network as one address', () => {
    expect(ipBucket('2001:db8:1:2:3:4:5:6')).toBe(ipBucket('2001:DB8:1:2::9'));
    expect(ipBucket('2001:db8:1:2::1')).not.toBe(ipBucket('2001:db8:1:3::1'));
    expect(ipBucket('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(ipBucket('::ffff:192.0.2.1')).toBe('192.0.2.1');
  });
});

describe('names and pictures', () => {
  it('do not hold up a login, and are there the next time', async () => {
    user = { name: 'Alice\u202e', imageUrl: 'ipfs://bafyexample', profile: { id: '1' } };
    const start = Date.now();
    const tokens = await login(auth, createBrowser(auth.origin), alice());
    expect(Date.now() - start).toBeLessThan(2500);
    const ask = () => oidc.fetchUserInfo(auth.client, tokens.access_token, alice().address);
    expect(await ask()).toEqual({ sub: alice().address });
    const complete = {
      sub: alice().address,
      name: 'Alice\ufffd',
      preferred_username: 'slow.eth',
      picture: `${auth.origin}/avatar/${alice().address}`,
    };
    await vi.waitFor(async () => expect(await ask()).toEqual(complete), 10_000);
    expect(asked[0]).toMatchObject({
      token: 'Bearer local-only-gateway',
      body: { operationName: 'Users', variables: { where: { id: alice().address.toLowerCase() } } },
    });
    // Fresh enough, so not asked again.
    await login(auth, createBrowser(auth.origin), alice());
    expect(asked.length).toBe(1);
  });
});

it('a login by another wallet replaces the first one', async () => {
  const b = createBrowser(auth.origin);
  const first = await login(auth, b, alice());
  const bob = auth.chain.wallet(2);
  const { url, finish } = await startLogin(auth, { prompt: 'login' });
  const page = (await b.get(url)).headers.get('location')!;
  const start = await b.post(`${page}/message`, { address: bob.address });
  const { nonce, message } = (await start.json()) as { nonce: string; message: string };
  const signature = await bob.signMessage({ message });
  const { next } = (await (await b.post(`${page}/verify`, { nonce, signature })).json()) as {
    next: string;
  };
  // The library first signs the old wallet out, with a form that sends itself.
  const form = await (await b.get(next)).text();
  const xsrf = form.match(/name="xsrf" value="([^"]+)"/)![1]!;
  const resumed = await b.form('/session/end/confirm', { xsrf, logout: 'yes' });
  const callback = (await b.get(resumed.headers.get('location')!)).headers.get('location')!;
  expect((await finish(callback)).claims()!.sub).toBe(bob.address);
  await expect(
    oidc.fetchUserInfo(auth.client, first.access_token, alice().address),
  ).rejects.toThrow();
});
