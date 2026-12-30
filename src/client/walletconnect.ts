import { EthereumProvider } from '@walletconnect/ethereum-provider';
import type { Provider } from './main.ts';
import { qrCode } from './qr.ts';

/**
 * In its own file, so its large code is only loaded for people who choose it. The code to scan is
 * drawn here: WalletConnect's own window needs inline styles and several outside servers.
 * `account` keeps an earlier connection if it is with that account.
 */
export async function connect(o: {
  projectId: string;
  chainId: number;
  account?: string;
  place: HTMLElement;
}): Promise<Provider> {
  const provider = await EthereumProvider.init({
    projectId: o.projectId,
    showQrModal: false,
    optionalChains: [o.chainId],
    optionalMethods: ['personal_sign', 'eth_signTypedData_v4', 'wallet_switchEthereumChain'],
    metadata: {
      name: 'Society Protocol',
      description: 'Sign in and approve changes',
      url: location.origin,
      icons: [],
    },
  });
  const known = provider.accounts.some((a) => a.toLowerCase() === o.account?.toLowerCase());
  if (provider.session && known) return provider as Provider;
  if (provider.session) await provider.disconnect();
  provider.on('display_uri', (uri) => o.place.replaceChildren(...invitation(uri)));
  try {
    await provider.connect();
  } finally {
    o.place.replaceChildren();
  }
  return provider as Provider;
}

function invitation(uri: string): Node[] {
  const text = document.createElement('p');
  text.textContent = 'Scan this with your wallet app.';
  const rows = qrCode(uri);
  const size = rows.length + 8; // the empty border that readers need
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'Code to scan with your wallet app');
  const path = document.createElementNS(svg.namespaceURI, 'path');
  path.setAttribute(
    'd',
    rows
      .flatMap((row, y) => row.map((dark, x) => (dark ? `M${x + 4} ${y + 4}h1v1h-1z` : '')))
      .join(''),
  );
  svg.append(path);
  const link = document.createElement('a');
  link.href = uri;
  link.textContent = 'Open a wallet app on this device';
  const here = document.createElement('p');
  here.append(link);
  return [text, svg, here];
}
