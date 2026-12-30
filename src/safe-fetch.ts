import { lookup } from 'node:dns/promises';
import type { IncomingMessage } from 'node:http';
import { request } from 'node:https';
import { BlockList, isIPv4, type LookupFunction } from 'node:net';

export interface SafeFetchOptions {
  maxBytes: number;
  /** For everything together: name lookup, redirects and body. */
  timeoutMs: number;
  /** Accepted content types, such as `image/png`. */
  types: string[];
  /** Sent as a POST. A POST is not redirected. */
  json?: unknown;
}

const MAX_REDIRECTS = 3;

const special = new BlockList();
for (const range of [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10', // CGNAT
  '127.0.0.0/8',
  '169.254.0.0/16', // link-local and cloud metadata
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/3', // multicast and reserved
  // Inside the public IPv6 range, but tunnels to IPv4 or not routed
  '2001::/23',
  '2001:db8::/32',
  '2002::/16',
  '3fff::/20',
]) {
  const [net, bits] = range.split('/') as [string, string];
  special.addSubnet(net, Number(bits), isIPv4(net) ? 'ipv4' : 'ipv6');
}
/** All public IPv6 addresses are in here; mapped IPv4, loopback, private and link-local are not. */
const publicIPv6 = new BlockList();
publicIPv6.addSubnet('2000::', 3, 'ipv6');

export function isPublicAddress(ip: string): boolean {
  if (isIPv4(ip)) return !special.check(ip, 'ipv4');
  return publicIPv6.check(ip, 'ipv6') && !special.check(ip, 'ipv6');
}

/** Fetches an address chosen by a user. Never reaches this machine or its network. Throws if refused. */
export async function safeFetch(
  url: string,
  options: SafeFetchOptions,
): Promise<{ body: Buffer; type: string }> {
  const signal = AbortSignal.timeout(options.timeoutMs);
  let target = new URL(url);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await open(target, options, signal);
    const status = res.statusCode ?? 0;
    if (status >= 300 && status < 400 && res.headers.location && options.json === undefined) {
      res.destroy();
      target = new URL(res.headers.location, target);
      continue;
    }
    try {
      return await read(res, status, options);
    } finally {
      res.destroy();
    }
  }
  throw new Error('Too many redirects');
}

async function open(
  target: URL,
  { json }: SafeFetchOptions,
  signal: AbortSignal,
): Promise<IncomingMessage> {
  if (target.protocol !== 'https:') throw new Error('Only https addresses are allowed');
  if (target.username || target.password)
    throw new Error('Addresses with a user name or password are not allowed');
  const aborted = new Promise<never>((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });
  const addresses = await Promise.race([
    lookup(target.hostname.replace(/^\[|\]$/g, ''), { all: true }),
    aborted,
  ]);
  if (!addresses.length || !addresses.every((a) => isPublicAddress(a.address)))
    throw new Error('This address is not on the public internet');
  // Connect to the address that was checked; a second lookup could give another one.
  const pinned: LookupFunction = (_host, { all }, done) =>
    all ? done(null, addresses) : done(null, addresses[0]!.address, addresses[0]!.family);
  return new Promise((resolve, reject) => {
    const req = request(
      target,
      {
        method: json === undefined ? 'GET' : 'POST',
        headers: {
          'accept-encoding': 'identity',
          ...(json === undefined ? {} : { 'content-type': 'application/json' }),
        },
        agent: false,
        lookup: pinned,
        signal,
      },
      resolve,
    );
    req.on('error', reject);
    req.end(json === undefined ? undefined : JSON.stringify(json));
  });
}

async function read(res: IncomingMessage, status: number, { types, maxBytes }: SafeFetchOptions) {
  if (status !== 200) throw new Error(`The server answered ${status}`);
  const type = (res.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
  if (!types.includes(type)) throw new Error('This type of file is not allowed');
  if ((res.headers['content-encoding'] ?? 'identity') !== 'identity')
    throw new Error('Compressed answers are not allowed');
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of res as AsyncIterable<Buffer>) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new Error('The file is too large');
    chunks.push(chunk);
  }
  return { body: Buffer.concat(chunks), type };
}
