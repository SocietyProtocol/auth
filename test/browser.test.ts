import { mkdirSync } from 'node:fs';
import { type Browser, chromium, type Page } from '@playwright/test';
import * as oidc from 'openid-client';
import type { Hex, TypedDataDefinition } from 'viem';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import contract from '../contracts/outpost-wiki.json' with { type: 'json' };
import { type Auth, startAuth, startLogin, WIKI } from './harness.ts';
import type { TestWallet } from './kit/chain.ts';

/** Set this to a folder to look at the pages. */
const SHOTS = process.env.AUTH_SCREENSHOTS;

let auth: Auth;
let chromiumBrowser: Browser;
const problems: string[] = [];

beforeAll(async () => {
  auth = await startAuth();
  auth.useWiki(wiki());
  chromiumBrowser = await chromium.launch();
  if (SHOTS) mkdirSync(SHOTS, { recursive: true });
});
afterAll(async () => {
  await chromiumBrowser?.close();
  await auth?.stop();
});
afterEach(() => expect(problems.splice(0)).toEqual([]));

const alice = () => auth.chain.wallet(1);
const bob = () => auth.chain.wallet(2);

/** The smallest site that uses the login service. */
function wiki(): import('node:http').RequestListener {
  const logins = new Map<string, Awaited<ReturnType<typeof startLogin>>['finish']>();
  let idToken = '';
  return async (req, res) => {
    const url = new URL(req.url!, auth.wikiOrigin);
    const show = (body: string) =>
      res
        .writeHead(200, { 'content-type': 'text/html' })
        .end(`<!doctype html><title>Wiki</title>${body}`);
    const go = (to: string) => res.writeHead(303, { location: to }).end();
    if (url.pathname === '/login') {
      const { url: to, finish } = await startLogin(auth, Object.fromEntries(url.searchParams));
      logins.set(new URL(to).searchParams.get('state')!, finish);
      return go(to);
    }
    if (url.pathname === '/auth/callback') {
      const tokens = await logins.get(url.searchParams.get('state')!)!(url.href);
      idToken = tokens.id_token!;
      return show(
        `<p id="user">${tokens.claims()!.sub}</p><form method="post" action="/logout"><button>Sign out</button></form>`,
      );
    }
    if (url.pathname === '/logout')
      return go(
        oidc.buildEndSessionUrl(auth.client, {
          id_token_hint: idToken,
          post_logout_redirect_uri: `${auth.wikiOrigin}/`,
        }).href,
      );
    return show(`<p id="home">${url.pathname}</p>`);
  };
}

interface Options {
  wallets?: Record<string, Pick<TestWallet, 'address' | 'signMessage' | 'signTypedData'>>;
  reject?: boolean;
  dark?: boolean;
  phone?: boolean;
}
/** A page in a fresh browser, with one announced wallet (EIP-6963) per entry. */
async function open({
  wallets = {},
  reject = false,
  dark = false,
  phone = false,
}: Options = {}): Promise<Page> {
  const context = await chromiumBrowser.newContext({
    ignoreHTTPSErrors: true,
    colorScheme: dark ? 'dark' : 'light',
    viewport: phone ? { width: 360, height: 740 } : { width: 1100, height: 800 },
  });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  page.on('console', (m) => {
    // Refused tries are part of some tests; anything else, such as a blocked style, is a bug.
    if (m.type() === 'error' && !/status of 4\d\d/.test(m.text())) problems.push(m.text());
  });
  page.on('pageerror', (e) => problems.push(String(e)));
  await context.exposeFunction(
    'testWallet',
    async (name: string, method: string, params: string[]) => {
      const wallet = wallets[name]!;
      switch (method) {
        case 'eth_requestAccounts':
          return [wallet.address.toLowerCase()];
        case 'eth_chainId':
          return '0x7a69';
        case 'personal_sign':
          return reject ? null : wallet.signMessage({ message: { raw: params[0] as Hex } });
        case 'eth_signTypedData_v4': {
          const { types, ...rest } = JSON.parse(params[1]!);
          // Real wallets need the domain type; viem adds its own.
          if (!types.EIP712Domain) throw new Error('No EIP712Domain');
          delete types.EIP712Domain;
          return wallet.signTypedData({ types, ...rest } as TypedDataDefinition);
        }
        default:
          throw new Error(`Unexpected ${method}`);
      }
    },
  );
  await context.addInitScript((names: string[]) => {
    const details = names.map((name) => ({
      info: {
        uuid: crypto.randomUUID(),
        name,
        rdns: 'test.wallet',
        icon: `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8"><rect width="8" height="8" fill="#888"/></svg>')}`,
      },
      provider: {
        async request({ method, params }: { method: string; params?: unknown[] }) {
          const answer = await (window as any).testWallet(name, method, params ?? []);
          if (answer === null)
            throw Object.assign(new Error('User rejected the request.'), { code: 4001 });
          return answer;
        },
      },
    }));
    const announce = () =>
      details.forEach((detail) =>
        window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail })),
      );
    window.addEventListener('eip6963:requestProvider', announce);
    announce();
  }, Object.keys(wallets));
  return page;
}

const shot = async (page: Page, name: string) => {
  if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png`, fullPage: true });
};
const signIn = async (page: Page, name = 'Alice wallet') => {
  await page.goto(`${auth.wikiOrigin}/login`);
  await page.getByRole('button', { name }).click();
  await page.waitForURL(`${auth.wikiOrigin}/**`);
};

async function createRequest(actor: string): Promise<string> {
  const { typedData } = contract.messages.SubmitProposal;
  const res = await fetch(`${auth.origin}/api/sign-requests`, {
    method: 'POST',
    headers: { authorization: WIKI, 'content-type': 'application/json' },
    body: JSON.stringify({
      actor,
      typedData,
      summary: {
        title: 'Submit a change to a protected page',
        lines: [
          { label: 'Page', value: 'Example handbook / Welcome' },
          { label: 'What changes', value: 'Corrects the opening hours and adds a map' },
        ],
        detailsUrl: `${auth.wikiOrigin}/proposals/1`,
      },
      returnUrl: `${auth.wikiOrigin}/signed`,
      expiresAt: new Date(Date.now() + 900_000).toISOString(),
    }),
  });
  return ((await res.json()) as { id: string }).id;
}
const storedSignature = async (id: string) =>
  (await auth.db.query('SELECT signature FROM sign_requests WHERE id = $1', [id])).rows[0]
    .signature;

describe('in a real browser', () => {
  it('signs in with a wallet, stays signed in, and signs out', async () => {
    const page = await open({ wallets: { 'Alice wallet': alice(), 'Bob wallet': bob() } });
    await signIn(page);
    expect(await page.textContent('#user')).toBe(alice().address);
    await page.goto(`${auth.wikiOrigin}/login`);
    expect(await page.textContent('#user')).toBe(alice().address);

    await page.getByRole('button', { name: 'Sign out' }).click();
    await page.getByRole('heading', { name: 'Sign out?' }).waitFor();
    await shot(page, 'sign-out');
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await page.waitForURL(`${auth.wikiOrigin}/`);
    await page.goto(`${auth.wikiOrigin}/login`);
    await page.getByRole('heading', { name: 'Sign in' }).waitFor();
    await page.context().close();
  });

  it('switches to another wallet', async () => {
    const page = await open({ wallets: { 'Alice wallet': alice(), 'Bob wallet': bob() } });
    await signIn(page);
    await page.goto(`${auth.wikiOrigin}/login?prompt=login`);
    await page.getByRole('button', { name: 'Bob wallet' }).click();
    await page.waitForURL(`${auth.wikiOrigin}/**`);
    expect(await page.textContent('#user')).toBe(bob().address);
    await page.context().close();
  });

  it('explains a cancelled signature and lets the person try again', async () => {
    const page = await open({ wallets: { 'Alice wallet': alice() }, reject: true });
    await page.goto(`${auth.wikiOrigin}/login`);
    await page.getByRole('button', { name: 'Alice wallet' }).click();
    await page.getByRole('alert').getByText('You cancelled this in your wallet').waitFor();
    expect(await page.getByRole('button', { name: 'Alice wallet' }).isEnabled()).toBe(true);
    await shot(page, 'login-cancelled');
    await page.context().close();
  });

  it('says what to do without a wallet', async () => {
    const page = await open();
    await page.goto(`${auth.wikiOrigin}/login`);
    await page.getByText('No wallet was found').waitFor();
    await shot(page, 'login-no-wallet');
    await page.context().close();
  });

  it('shows the name and the headings in Inter, from our own server', async () => {
    const id = await createRequest(alice().address);
    const page = await open({ wallets: { 'Alice wallet': alice() } });
    await signIn(page);
    await page.goto(`${auth.origin}/sign/${id}`);
    const seen = await page.evaluate(async () => {
      await document.fonts.ready;
      const styles = [...document.querySelectorAll('header, h1, h2')].map((e) =>
        getComputedStyle(e),
      );
      return {
        texts: styles.map((s) => `${s.fontFamily.split(',')[0]} ${s.fontWeight}`),
        loaded: [...document.fonts]
          .filter((f) => f.status === 'loaded')
          .map((f) => `${f.family} ${f.weight}`),
      };
    });
    expect(seen.texts).toEqual(['Inter 400', 'Inter 400', 'Inter 800']);
    expect(seen.loaded).toEqual(['Inter 100 900']); // one file with all weights: no made-up bold
    await page.context().close();
  });

  it('signs a request and goes back to the wiki', async () => {
    const id = await createRequest(alice().address);
    const page = await open({ wallets: { 'Alice wallet': alice(), 'Bob wallet': bob() } });
    await signIn(page, 'Bob wallet');
    await page.goto(`${auth.origin}/sign/${id}`);
    await page.getByRole('heading', { name: 'This is for another wallet' }).waitFor();
    await shot(page, 'sign-wrong-wallet');
    await page.getByRole('button', { name: 'Bob wallet' }).click();
    await page.getByRole('alert').getByText(`Switch it to ${alice().address}`).waitFor();

    await page.getByRole('button', { name: 'Alice wallet' }).click();
    await page.getByText('Corrects the opening hours').waitFor();
    expect(await page.getByText('"SubmitProposal"').first().isVisible()).toBe(false);
    await page.getByText('Show the exact message').click();
    await page.getByText('"SubmitProposal"').first().waitFor();
    await shot(page, 'sign-open');
    expect(await storedSignature(id)).toBeNull();
    await page.getByRole('button', { name: 'Alice wallet' }).click();
    await page.waitForURL(`${auth.wikiOrigin}/signed`);
    expect(await storedSignature(id)).toMatch(/^0x/);
    await page.context().close();
  });

  it('takes a signature that several owners finished elsewhere', async () => {
    const wallet = await auth.chain.contractWallet(auth.chain.wallet(3));
    const id = await createRequest(wallet.address);
    const page = await open({ wallets: { 'Shared wallet': wallet } });
    await signIn(page, 'Shared wallet');
    await page.goto(`${auth.origin}/sign/${id}`);
    await page.getByText('My wallet needs several signers').click();
    await page.getByRole('button', { name: 'Check' }).click();
    await page.getByRole('alert').getByText('does not match').waitFor();
    const { rows } = await auth.db.query('SELECT typed_data FROM sign_requests WHERE id = $1', [
      id,
    ]);
    await page.getByRole('textbox').fill(await wallet.signTypedData(rows[0].typed_data));
    await page.getByRole('button', { name: 'Check' }).click();
    await page.waitForURL(`${auth.wikiOrigin}/signed`);
    await page.context().close();
  });

  it('loads WalletConnect only when chosen, and shows a code to scan', async () => {
    const other = await startAuth({}, { WALLETCONNECT_PROJECT_ID: '0'.repeat(32) });
    const page = await open({ phone: true });
    const outside: string[] = [];
    await page.route(
      (url) => url.hostname !== 'localhost',
      (route) => {
        outside.push(new URL(route.request().url()).host);
        return route.fulfill({ body: '' });
      },
    );
    // A relay that accepts everything. No wallet ever answers.
    await page.routeWebSocket(/./, (ws) => {
      outside.push(new URL(ws.url()).host);
      ws.onMessage((m) =>
        ws.send(JSON.stringify({ id: JSON.parse(String(m)).id, jsonrpc: '2.0', result: 'ok' })),
      );
    });
    const scripts: string[] = [];
    page.on('request', (r) => void (r.resourceType() === 'script' && scripts.push(r.url())));
    try {
      await page.goto((await startLogin(other)).url);
      const button = page.getByRole('button', { name: 'WalletConnect' });
      await button.waitFor();
      expect(scripts.length).toBe(1);
      expect(outside).toEqual([]);
      await button.click();
      await page.getByRole('img', { name: 'Code to scan' }).waitFor();
      expect(
        await page.getByRole('link', { name: 'Open a wallet app' }).getAttribute('href'),
      ).toMatch(/^wc:/);
      expect(new Set(outside)).toEqual(
        new Set(['relay.walletconnect.org', 'verify.walletconnect.org']),
      );
      await shot(page, 'login-walletconnect');
    } finally {
      await page.context().close();
      await other.stop();
    }
  });

  it.each([
    ['light', {}],
    ['dark', { dark: true }],
    ['phone', { phone: true }],
    ['phone-dark', { phone: true, dark: true }],
  ])('fits and is readable: %s', async (name, look) => {
    const page = await open({
      wallets: { 'Alice wallet': alice(), 'Another wallet': bob() },
      ...look,
    });
    const check = async (what: string) => {
      await page.evaluate(() => document.fonts.ready);
      expect(await page.evaluate(() => document.fonts.check('16px Inter'))).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(
        true,
      );
      expect(await page.evaluate(lowContrast)).toEqual([]);
      await shot(page, `${what}-${name}`);
    };
    await page.goto(`${auth.wikiOrigin}/login`);
    await page.getByRole('button', { name: 'Alice wallet' }).waitFor();
    await check('login');
    await signIn(page);
    await page.goto(`${auth.origin}/sign/${await createRequest(alice().address)}`);
    await page.getByRole('button', { name: 'Alice wallet' }).waitFor();
    await check('sign');
    await page.goto(`${auth.origin}/session/end/success`);
    await check('signed-out');
    await page.goto(`${auth.origin}/login/old`);
    await check('error');
    await page.context().close();
  });
});

/** Runs in the page: texts below the 4.5:1 of WCAG AA. */
function lowContrast(): string[] {
  const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true })!;
  const luminance = (color: string) => {
    canvas.clearRect(0, 0, 1, 1);
    canvas.fillStyle = color;
    canvas.fillRect(0, 0, 1, 1);
    const [r, g, b] = [...canvas.getImageData(0, 0, 1, 1).data].map((v) => {
      const c = v / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const background = (el: Element | null): string => {
    if (!el) return 'white';
    const color = getComputedStyle(el).backgroundColor;
    return color === 'rgba(0, 0, 0, 0)' ? background(el.parentElement) : color;
  };
  return [...document.querySelectorAll('body *')]
    .filter((el) => [...el.childNodes].some((n) => n.nodeType === 3 && n.textContent!.trim()))
    .filter((el) => {
      const [a, b] = [luminance(getComputedStyle(el).color), luminance(background(el))].sort(
        (x, y) => y - x,
      );
      return (a! + 0.05) / (b! + 0.05) < 4.5;
    })
    .map((el) => el.textContent!.trim());
}
