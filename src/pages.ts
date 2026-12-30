import { getTypesForEIP712Domain, serializeTypedData, type Address } from 'viem';
import type { Assets } from './assets.ts';
import { Html, html, visibleJson } from './html.ts';
import type { SignRequest } from './sign-requests.ts';

interface Site {
  name: string;
  origin: string;
}
/** What the wallet script needs to know. */
export interface WalletOptions {
  chainId: number;
  projectId?: string;
}

let assets: Pick<Assets, 'script' | 'style'> = { script: '', style: '' };
export const useAssets = (a: Assets) => void (assets = a);

function page(title: string, body: Html, withScript = false): string {
  return html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <meta name="color-scheme" content="light dark" />
        <meta name="robots" content="noindex" />
        <title>${title} · Society Protocol</title>
        <link rel="icon" href="data:," />
        <link rel="stylesheet" href="/assets/${assets.style}" />
        ${withScript && html`<script type="module" src="/assets/${assets.script}"></script>`}
      </head>
      <body>
        <header>Society Protocol</header>
        <main>
          <h1>${title}</h1>
          ${body}
        </main>
      </body>
    </html>`.text;
}

const mono = (address: string) => html`<code class="address">${address}</code>`;

const walletPicker = (
  o: WalletOptions & {
    action: string;
    mode: 'login' | 'sign';
    actor?: Address;
    typedData?: string;
  },
) =>
  html`<section
    id="wallets"
    aria-label="Wallets"
    data-mode="${o.mode}"
    data-action="${o.action}"
    data-chain="${o.chainId}"
    data-project="${o.projectId}"
    data-actor="${o.actor}"
    data-typed="${o.typedData}"
  >
    <ul id="list"></ul>
    <div id="pairing"></div>
    <p id="none" hidden>
      No wallet was found in this browser. Install a wallet extension, or open this page in the
      browser inside your wallet app.
    </p>
    <p id="status" role="status"></p>
    <p id="error" role="alert"></p>
    <noscript
      ><p>This page needs JavaScript to talk to your wallet. Turn it on and reload.</p></noscript
    >
  </section>`;

export function loginPage(o: WalletOptions & { site: Site; action: string }): string {
  return page(
    'Sign in',
    html`<p>
        Choose a wallet to continue to the ${o.site.name}. You will sign a short message. It is free
        and sends no transaction.
      </p>
      ${walletPicker({ ...o, mode: 'login' })}
      <p class="quiet"><a href="${o.site.origin}/">Go back without signing in</a></p>`,
    true,
  );
}

/** Says nothing about the request: only the named wallet may see what it is about. */
export function signLoginPage(
  o: WalletOptions & { request: SignRequest; site: Site; action: string; signedInAs?: string },
): string {
  const { actor, returnUrl } = o.request;
  return page(
    o.signedInAs ? 'This is for another wallet' : 'Sign in to continue',
    html`${
        o.signedInAs &&
        html`<p>You are signed in as:</p>
          <p>${mono(o.signedInAs)}</p>`
      }
      <p>The ${o.site.name} asks this wallet to approve something:</p>
      <p>${mono(actor)}</p>
      <p>
        ${o.signedInAs ? 'To switch, choose that account in your wallet and sign in here.' : 'Sign in with it to see the request.'}
        Signing in is free and sends no transaction.
      </p>
      ${walletPicker({ ...o, actor, mode: 'login' })}
      <p class="quiet"><a href="${returnUrl}">Go back to the ${o.site.name}</a></p>`,
    true,
  );
}

export function signPage(
  o: WalletOptions & { request: SignRequest; site: Site; action: string },
): string {
  const { actor, summary, returnUrl, typedData } = o.request;
  const back = html`<p class="quiet"><a href="${returnUrl}">Go back to the ${o.site.name}</a></p>`;
  if (o.request.signature)
    return page(
      'Already signed',
      html`<p>You have signed this request. There is nothing more to do here.</p>
        ${back}`,
    );
  if (o.request.expired)
    return page(
      'This request has expired',
      html`<p>Go back to the ${o.site.name} and start again.</p>
        ${back}`,
    );

  // Wallets want the domain's own type spelled out.
  const full = serializeTypedData({
    ...typedData,
    types: {
      EIP712Domain: getTypesForEIP712Domain({ domain: typedData.domain }),
      ...typedData.types,
    },
  } as Parameters<typeof serializeTypedData>[0]);
  const { domain, primaryType, message, types } = typedData;
  const exact = visibleJson(JSON.stringify({ message, primaryType, domain, types }, null, 2));
  return page(
    'Approve with your wallet',
    html`<p>The ${o.site.name} asks you to approve this:</p>
      <div class="request">
        <h2><bdi>${summary.title}</bdi></h2>
        <dl>
          ${summary.lines.map(
            ({ label, value }) =>
              html`<div>
                <dt>${label}</dt>
                <dd><bdi>${value}</bdi></dd>
              </div>`,
          )}
        </dl>
        ${summary.detailsUrl && html`<p><a href="${summary.detailsUrl}" target="_blank" rel="noopener">See everything (new tab)</a></p>`}
      </div>
      <p>Sign with this wallet. It is free and sends no transaction.</p>
      <p>${mono(actor)}</p>
      ${walletPicker({ ...o, actor, mode: 'sign', typedData: visibleJson(full) })}
      <details>
        <summary>Show the exact message</summary>
        <pre tabindex="0">${exact}</pre>
      </details>
      <details>
        <summary>My wallet needs several signers</summary>
        <form id="shared">
          <label for="signature"
            >Paste the finished signature. Leave this empty if your wallet approved the message on
            the blockchain.</label
          >
          <textarea id="signature" rows="3" spellcheck="false" autocomplete="off"></textarea>
          <button>Check</button>
        </form>
      </details>
      ${back}`,
    true,
  );
}

export function signOutPage(form: string, siteName?: string): string {
  // The library wrote this form. Both buttons belong to it.
  return page(
    'Sign out?',
    html`<p>
        This ends your login for all Society sites. A site that keeps its own login, such as the
        forum, may need you to sign out there too.
      </p>
      ${new Html(form)}
      <p class="buttons">
        <button form="op.logoutForm" name="logout" value="yes">Sign out</button>
        ${siteName && html`<button form="op.logoutForm" class="second">Only sign out of the ${siteName}</button>`}
      </p>`,
  );
}

const links = (sites: Site[]) =>
  html`<ul class="links">
    ${sites.map((s) => html`<li><a href="${s.origin}/">Go to the ${s.name}</a></li>`)}
  </ul>`;

export const signedOutPage = (sites: Site[]) => page('You are signed out', links(sites));

export function errorPage(status: number, sites: Site[], loginExpired = false): string {
  if (loginExpired)
    return page(
      'This sign-in page is no longer valid',
      html`<p>
          It may be too old, already used, or replaced by a newer one in another tab. Go back and
          sign in again.
        </p>
        ${links(sites)}`,
    );
  if (status === 404)
    return page(
      'Page not found',
      html`<p>There is nothing at this address.</p>
        ${links(sites)}`,
    );
  if (status === 429)
    return page(
      'Too many tries',
      html`<p>There were too many tries from your network. Wait ten minutes and try again.</p>`,
    );
  if (status < 500)
    return page(
      'This did not work',
      html`<p>The request was not valid. Go back and try again.</p>
        ${links(sites)}`,
    );
  return page(
    'Something went wrong',
    html`<p>The problem is on our side. Try again in a few minutes.</p>
      ${links(sites)}`,
  );
}
