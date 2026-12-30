// The only script on the login pages: finds wallets, asks one to sign, and sends the answer.

export interface Provider {
  /** WalletConnect takes a time limit in seconds. Other wallets ignore it. */
  request(call: { method: string; params?: unknown[] }, seconds?: number): Promise<unknown>;
}
interface Wallet {
  name: string;
  icon?: string;
  connect(): Promise<Provider>;
}
interface Announcement {
  info: { uuid: string; name: string; icon: string };
  provider: Provider;
}

const DAY = 86_400;
const NETWORKS: Record<number, string> = { 1: 'Ethereum', 11155111: 'Sepolia' };

const byId = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const box = byId('wallets');
const { mode, action = '', project, actor, typed } = box.dataset;
const chainId = Number(box.dataset.chain);

class Shown extends Error {}

const say = (text: string) => (byId('status').textContent = text);

async function post(path: string, body: object): Promise<Record<string, string>> {
  const res = await fetch(path, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(() => {
    throw new Shown('We could not reach the server. Check your connection and try again.');
  });
  const answer = await res.json().catch(() => ({}));
  if (!res.ok) throw new Shown(answer.error ?? 'Something went wrong. Try again in a minute.');
  return answer;
}

async function pickAccount(provider: Provider): Promise<string> {
  const accounts = (await provider.request({ method: 'eth_requestAccounts' })) as string[];
  if (!accounts[0]) throw new Shown('Your wallet did not share an account. Please try again.');
  if (!actor) return accounts[0];
  const match = accounts.find((a) => a.toLowerCase() === actor.toLowerCase());
  if (!match)
    throw new Shown(`Your wallet is using ${accounts[0]}. Switch it to ${actor} and try again.`);
  return match;
}

/** A contract wallet lives on one chain, and some wallets refuse messages for a chain that is not selected. */
async function useOurChain(provider: Provider): Promise<void> {
  if (Number(await provider.request({ method: 'eth_chainId' })) === chainId) return;
  await provider.request({
    method: 'wallet_switchEthereumChain',
    params: [{ chainId: `0x${chainId.toString(16)}` }],
  });
}

const hex = (text: string) =>
  `0x${Array.from(new TextEncoder().encode(text), (b) => b.toString(16).padStart(2, '0')).join('')}`;

async function login(provider: Provider): Promise<string> {
  const address = await pickAccount(provider);
  await useOurChain(provider).catch(() => {}); // most wallets can sign this on any chain
  const { nonce, message } = await post(`${action}/message`, { address });
  say('Sign the message in your wallet.');
  const signature = await provider.request({
    method: 'personal_sign',
    params: [hex(message!), address],
  });
  say('Checking…');
  return (await post(`${action}/verify`, { nonce, signature })).next!;
}

async function sign(provider: Provider): Promise<string> {
  const address = await pickAccount(provider);
  await useOurChain(provider).catch(() => {
    throw new Shown(
      `Switch your wallet to the ${NETWORKS[chainId] ?? 'local test'} network and try again.`,
    );
  });
  say('Check the message in your wallet and sign it.');
  const call = { method: 'eth_signTypedData_v4', params: [address, typed] };
  return sendSignature((await provider.request(call, DAY)) as string);
}

async function sendSignature(signature: string): Promise<string> {
  say('Checking…');
  return (await post(action, { signature })).next!;
}

function explain(e: unknown): string {
  if (e instanceof Shown) return e.message;
  const { code, message = '' } = (e ?? {}) as { code?: number; message?: string };
  if (code === 4001 || /reject|denied|cancel/i.test(message))
    return 'You cancelled this in your wallet. Nothing was signed.';
  if (code === -32002)
    return 'Your wallet already shows a request. Open it and finish or cancel that one.';
  return 'Your wallet reported a problem. Open it, check that it is unlocked, and try again.';
}

/** Runs one try at a time and goes on to the next page if it works. */
async function run(work: () => Promise<string>): Promise<void> {
  const buttons = document.querySelectorAll('button');
  const from = document.activeElement as HTMLElement | null;
  buttons.forEach((b) => (b.disabled = true));
  byId('error').textContent = '';
  try {
    location.assign(await work());
    say('Done. Taking you back…');
  } catch (e) {
    say('');
    byId('error').textContent = explain(e);
    buttons.forEach((b) => (b.disabled = false));
    from?.focus();
  }
}

function addWallet(wallet: Wallet): void {
  const button = document.createElement('button');
  button.type = 'button';
  const icon = document.createElement(wallet.icon ? 'img' : 'span');
  icon.className = 'icon';
  if (icon instanceof HTMLImageElement) {
    icon.src = wallet.icon!;
    icon.alt = '';
  }
  button.append(icon, wallet.name);
  button.onclick = () =>
    run(async () => {
      say(`Waiting for ${wallet.name}…`);
      const provider = await wallet.connect();
      return mode === 'login' ? login(provider) : sign(provider);
    });
  const item = document.createElement('li');
  item.append(button);
  byId('list').append(item);
  byId('none').hidden = true;
}

const seen = new Set<string>();
addEventListener('eip6963:announceProvider', (event) => {
  const { info, provider } = (event as CustomEvent<Announcement>).detail;
  if (seen.has(info.uuid)) return;
  seen.add(info.uuid);
  // The page's rules allow only embedded pictures.
  const icon = info.icon?.startsWith('data:image/') ? info.icon : undefined;
  addWallet({ name: info.name, icon, connect: async () => provider });
});
dispatchEvent(new Event('eip6963:requestProvider'));

if (project)
  addWallet({
    name: 'WalletConnect',
    connect: async () =>
      (await import('./walletconnect.ts')).connect({
        projectId: project,
        chainId,
        account: mode === 'sign' ? actor : undefined, // a new login may be with another account
        place: byId('pairing'),
      }),
  });

setTimeout(() => {
  // Wallet apps with their own browser often have only the older way.
  const { ethereum } = window as { ethereum?: Provider };
  if (!seen.size && ethereum) addWallet({ name: 'Browser wallet', connect: async () => ethereum });
  byId('none').hidden = byId('list').childElementCount > 0;
}, 500);

const shared = document.getElementById('shared');
if (shared)
  shared.onsubmit = (event) => {
    event.preventDefault();
    const text = byId<HTMLTextAreaElement>('signature').value.trim();
    void run(() => sendSignature(text || '0x'));
  };
