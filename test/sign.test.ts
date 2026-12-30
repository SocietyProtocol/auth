import { hashTypedData, type TypedDataDefinition } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import contract from '../contracts/outpost-wiki.json' with { type: 'json' };
import {
  type Auth,
  type Browser,
  createBrowser,
  FORUM,
  login,
  startAuth,
  WIKI,
} from './harness.ts';
import type { TestWallet } from './kit/chain.ts';

let auth: Auth;
beforeAll(async () => void (auth = await startAuth()));
afterAll(() => auth.stop());

const alice = () => auth.chain.wallet(1);
const bob = () => auth.chain.wallet(2);
const { typedData } = contract.messages.MergeProposal as unknown as {
  typedData: TypedDataDefinition;
};
const good = () => ({
  actor: alice().address as string,
  typedData: typedData as object,
  summary: {
    title: 'Publish “Badges”',
    lines: [{ label: 'Change', value: 'Fixes <b>two</b> links' }],
    detailsUrl: `${auth.wikiOrigin}/proposals/1`,
  } as object,
  returnUrl: `${auth.wikiOrigin}/proposals/1/signed`,
  expiresAt: new Date(Date.now() + 900_000).toISOString(),
});
const api = (path: string, authorization: string, body?: object) =>
  fetch(`${auth.origin}/api/sign-requests${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { authorization, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
async function create(changes: Partial<ReturnType<typeof good>> = {}): Promise<string> {
  const res = await api('', WIKI, { ...good(), ...changes });
  expect(res.status).toBe(201);
  const { id, url } = (await res.json()) as { id: string; url: string };
  expect(url).toBe(`${auth.origin}/sign/${id}`);
  return id;
}
const result = async (id: string) =>
  (await (await api(`/${id}`, WIKI)).json()) as { signature: string | null };
async function signedIn(wallet: Pick<TestWallet, 'address' | 'signMessage'>): Promise<Browser> {
  const b = createBrowser(auth.origin);
  await login(auth, b, wallet);
  return b;
}

describe('approving a message', () => {
  it('shows it in plain words, stores the signature, and goes back', async () => {
    const id = await create();
    const b = await signedIn(alice());
    const page = await (await b.get(`/sign/${id}`)).text();
    expect(page).toContain('Publish “Badges”');
    expect(page).toContain('Fixes &lt;b&gt;two&lt;/b&gt; links');
    expect(page).toContain('MergeProposal');
    expect((await result(id)).signature).toBeNull();

    const signature = await alice().signTypedData(typedData);
    const res = await b.post(`/sign/${id}`, { signature });
    expect(await res.json()).toEqual({ next: good().returnUrl });
    expect(await result(id)).toMatchObject({ actor: alice().address, signature });
    expect((await b.post(`/sign/${id}`, { signature })).status).toBe(409);
    expect(await (await b.get(`/sign/${id}`)).text()).toContain('Already signed');
  });

  it('refuses a signature by another wallet or for another message', async () => {
    const id = await create();
    const b = await signedIn(alice());
    for (const signature of [
      await bob().signTypedData(typedData),
      await alice().signTypedData({
        ...typedData,
        message: { ...typedData.message, proposal: 'other' },
      }),
      '0x',
      'nonsense',
    ])
      expect((await b.post(`/sign/${id}`, { signature })).status).toBe(400);
    expect((await result(id)).signature).toBeNull();
  });

  it('tells the wrong wallet nothing, and lets it switch', async () => {
    const id = await create();
    const b = await signedIn(bob());
    const page = await (await b.get(`/sign/${id}`)).text();
    expect(page).toContain('This is for another wallet');
    expect(page).toContain(alice().address);
    expect(page).not.toContain('Badges');
    expect(page).not.toContain('MergeProposal');
    const signature = await alice().signTypedData(typedData);
    expect((await b.post(`/sign/${id}`, { signature })).status).toBe(403);
    expect((await b.post(`/sign/${id}/message`, { address: bob().address })).status).toBe(403);

    await switchTo(b, id);
    expect(await (await b.get(`/sign/${id}`)).text()).toContain('Badges');
    expect((await b.post(`/sign/${id}`, { signature })).status).toBe(200);
  });

  it('ends the old login when switching', async () => {
    const id = await create();
    const b = createBrowser(auth.origin);
    const tokens = await login(auth, b, bob());
    await switchTo(b, id);
    const me = await fetch(`${auth.origin}/me`, {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect(me.status).toBe(401);
  });

  it('asks someone without a login to sign in first', async () => {
    const id = await create();
    const b = createBrowser(auth.origin);
    const page = await (await b.get(`/sign/${id}`)).text();
    expect(page).toContain('Sign in to continue');
    expect(page).not.toContain('Badges');
    await switchTo(b, id);
    expect(await (await b.get(`/sign/${id}`)).text()).toContain('Badges');
  });

  it('works for contract wallets, also when the owners approved it on the blockchain', async () => {
    const wallet = await auth.chain.contractWallet(auth.chain.wallet(3));
    const b = await signedIn(wallet);
    const first = await create({ actor: wallet.address });
    expect(
      (await b.post(`/sign/${first}`, { signature: await wallet.signTypedData(typedData) })).status,
    ).toBe(200);
    const second = await create({ actor: wallet.address });
    expect((await b.post(`/sign/${second}`, { signature: '0x' })).status).toBe(400);
    await wallet.approve(hashTypedData(typedData));
    expect((await b.post(`/sign/${second}`, { signature: '0x' })).status).toBe(200);
    expect((await result(second)).signature).toBe('0x');
  });

  it('keeps the request open when the chain cannot be asked', async () => {
    const wallet = await auth.chain.contractWallet(auth.chain.wallet(4));
    const b = await signedIn(wallet);
    const id = await create({ actor: wallet.address });
    const signature = await wallet.signTypedData(typedData);
    auth.chain.breakRpc(true);
    const res = await b
      .post(`/sign/${id}`, { signature })
      .finally(() => auth.chain.breakRpc(false));
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toContain('could not check');
    expect((await b.post(`/sign/${id}`, { signature })).status).toBe(200);
  });

  it('stops at the end time', async () => {
    const id = await create();
    const b = await signedIn(alice());
    await auth.db.query('UPDATE sign_requests SET expires_at = now() WHERE id = $1', [id]);
    expect(await (await b.get(`/sign/${id}`)).text()).toContain('has expired');
    const signature = await alice().signTypedData(typedData);
    expect((await b.post(`/sign/${id}`, { signature })).status).toBe(409);
  });

  async function switchTo(b: Browser, id: string) {
    const start = await b.post(`/sign/${id}/message`, { address: alice().address });
    const { nonce, message } = (await start.json()) as { nonce: string; message: string };
    const signature = await alice().signMessage({ message });
    // A message made for one page is not good for another.
    const other = await create();
    expect((await b.post(`/sign/${other}/verify`, { nonce, signature })).status).toBe(400);
    const res = await b.post(`/sign/${id}/verify`, { nonce, signature });
    expect(await res.json()).toEqual({ next: `/sign/${id}` });
  }
});

describe('the interface for our services', () => {
  it('takes a title that was cut in the middle of an emoji', async () => {
    const id = await create({ summary: { title: `Publish ${'🎉'.slice(0, 1)}…`, lines: [] } });
    const page = await (await (await signedIn(alice())).get(`/sign/${id}`)).text();
    expect(page).toContain('Publish \ufffd…');
  });

  it('needs the secret of the wiki, and no other client has a use for it', async () => {
    const wrong = ['', 'Basic', WIKI.slice(0, -4), WIKI.replace('Basic', 'Bearer'), FORUM];
    const id = await create();
    for (const authorization of wrong) {
      expect((await api('', authorization, good())).status).toBe(401);
      expect((await api(`/${id}`, authorization)).status).toBe(401);
    }
    expect((await api('/unknown', WIKI)).status).toBe(404);
  });

  it('takes the longest text the wiki sends, and nothing much larger', async () => {
    const lines = [2000, 300, 200].map((n) => ({ label: 'x', value: '文'.repeat(n) }));
    await create({ summary: { title: '文'.repeat(200), lines } });
    const large = Array.from({ length: 10 }, () => ({ label: 'x', value: 'x'.repeat(2000) }));
    const res = await api('', WIKI, { ...good(), summary: { title: 'x', lines: large } });
    expect(res.status).toBe(413);
  });

  it('has a limit for each wallet, and one for the wiki, and signing in goes on', async () => {
    const ask = async (actor: string) => (await api('', WIKI, { ...good(), actor })).status;
    const full = (bucket: string, count: number) =>
      auth.db.query(
        `INSERT INTO rate_counters
         VALUES ($1, to_timestamp(floor(extract(epoch FROM now()) / 600) * 600), $2)
         ON CONFLICT (bucket, window_start) DO UPDATE SET count = excluded.count`,
        [bucket, count],
      );
    await auth.db.query('DELETE FROM rate_counters');
    try {
      await full(`sign-request:outpost-wiki:${alice().address}`, 59);
      expect([await ask(alice().address), await ask(alice().address)]).toEqual([201, 429]);
      expect(await ask(bob().address)).toBe(201);
      await full('sign-request:outpost-wiki', 299);
      expect([await ask(bob().address), await ask(bob().address)]).toEqual([201, 429]);
      await signedIn(bob());
    } finally {
      await auth.db.query('DELETE FROM rate_counters');
    }
  });

  it.each<[string, () => object]>([
    ['a return address on another site', () => ({ returnUrl: 'https://evil.example/' })],
    [
      'a return address that only looks right',
      () => ({ returnUrl: `${auth.wikiOrigin}@evil.example/` }),
    ],
    [
      'a script as details address',
      () => ({ summary: { ...good().summary, detailsUrl: 'javascript:alert(1)' } }),
    ],
    ['no summary', () => ({ summary: undefined })],
    ['an empty line', () => ({ summary: { title: 'x', lines: [{ label: 'x', value: '' }] } })],
    ['a wrong actor', () => ({ actor: '0x123' })],
    ['a time in the past', () => ({ expiresAt: new Date(Date.now() - 1).toISOString() })],
    [
      'a time too far away',
      () => ({ expiresAt: new Date(Date.now() + 2 * 86_400_000).toISOString() }),
    ],
    [
      'another chain',
      () => ({ typedData: { ...typedData, domain: { ...typedData.domain, chainId: 1 } } }),
    ],
    [
      'the message of a token contract',
      () => ({
        typedData: {
          ...typedData,
          domain: {
            name: 'USD Coin',
            version: '2',
            chainId: 31337,
            verifyingContract: alice().address,
          },
        },
      }),
    ],
    [
      'our name with a contract added',
      () => ({
        typedData: {
          ...typedData,
          domain: { ...typedData.domain, verifyingContract: alice().address },
        },
      }),
    ],
    [
      'a name every object has',
      () => ({ typedData: { ...typedData, primaryType: 'constructor', types: {} } }),
    ],
    [
      'a kind of message in a list',
      () => ({ typedData: { ...typedData, primaryType: ['MergeProposal'] } }),
    ],
    [
      'a list of values instead of a message',
      () => ({ typedData: { ...typedData, message: Object.values(typedData.message!) } }),
    ],
    ['no message', () => ({ typedData: { ...typedData, message: null } })],
    ['nothing to sign', () => ({ typedData: null })],
    ['a broken message', () => ({ typedData: { ...typedData, message: {} } })],
    [
      'a field that the signature would not cover',
      () => ({
        typedData: { ...typedData, message: { ...typedData.message, note: 'Fixes a typo' } },
      }),
    ],
    [
      'another kind of message under our name',
      () => ({
        typedData: {
          domain: typedData.domain,
          primaryType: 'Permit',
          types: { Permit: [{ name: 'spender', type: 'address' }] },
          message: { spender: alice().address },
        },
      }),
    ],
    [
      'our message with other fields',
      () => ({
        typedData: { ...typedData, types: { MergeProposal: [{ name: 'repo', type: 'string' }] } },
      }),
    ],
  ])('refuses %s', async (_, changes) => {
    const res = await api('', WIKI, { ...good(), ...changes() });
    expect(res.status).toBe(400);
    expect(await res.json()).toHaveProperty('error');
  });
});
