import {
  createServer,
  request as plainRequest,
  type RequestListener,
  type Server,
} from 'node:http';
import type { AddressInfo, LookupFunction } from 'node:net';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { isPublicAddress, safeFetch } from '../src/safe-fetch.ts';

// Names resolve as listed here, and connections end at a local server that remembers where they
// were going. Everything in between is the real code.
const names: Record<string, string[]> = {
  'good.test': ['93.184.215.14'],
  'other.test': ['2606:2800:21f:cb07:6820:80da:af6b:8b2c'],
  'inside.test': ['10.0.0.5'],
  'mixed.test': ['93.184.215.14', '127.0.0.1'],
};
const connectedTo: string[] = [];
let server: Server;
let answer: RequestListener;

vi.mock('node:dns/promises', () => ({
  lookup: async (host: string) =>
    (names[host] ?? [host]).map((address) => ({ address, family: address.includes(':') ? 6 : 4 })),
}));
vi.mock('node:https', () => ({
  request: (
    url: URL,
    { lookup, ...options }: { lookup: LookupFunction },
    done: Parameters<typeof plainRequest>[2],
  ) => {
    lookup(url.hostname, {}, (_error, address) => connectedTo.push(String(address)));
    const { port } = server.address() as AddressInfo;
    return plainRequest(`http://127.0.0.1:${port}${url.pathname}`, options, done);
  },
}));

beforeAll(async () => {
  server = createServer((req, res) => answer(req, res));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
});
afterAll(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(() => void (connectedTo.length = 0));

const options = { maxBytes: 100, timeoutMs: 500, types: ['image/png'] };
const png: RequestListener = (_req, res) =>
  void res.writeHead(200, { 'content-type': 'image/PNG; x=y' }).end('image');
const redirect = (to: string): RequestListener => {
  let first = true;
  return (req, res) => {
    if (!first) return png(req, res);
    first = false;
    res.writeHead(302, { location: to }).end();
  };
};

it.each([
  '0.0.0.0',
  '10.1.2.3',
  '100.64.0.1',
  '127.0.0.1',
  '169.254.169.254',
  '172.31.255.255',
  '192.168.1.1',
  '224.0.0.1',
  '255.255.255.255',
  '::',
  '::1',
  '::ffff:127.0.0.1',
  '::ffff:8.8.8.8',
  '64:ff9b::7f00:1',
  'fd00:ec2::254',
  'fe80::1',
  'ff02::1',
  '2002:7f00:1::',
  '2001::1',
])('refuses %s', (ip) => expect(isPublicAddress(ip)).toBe(false));

it.each(['8.8.8.8', '100.128.0.1', '172.32.0.1', '2606:4700:4700::1111'])('allows %s', (ip) =>
  expect(isPublicAddress(ip)).toBe(true),
);

it('fetches from the address it checked', async () => {
  answer = png;
  expect(await safeFetch('https://good.test/a.png', options)).toEqual({
    body: Buffer.from('image'),
    type: 'image/png',
  });
  expect(connectedTo).toEqual(['93.184.215.14']);
});

it.each([
  'http://good.test/',
  'file:///etc/passwd',
  'https://inside.test/',
  'https://name:password@good.test/',
  'https://good.test@127.0.0.1/',
  'https://mixed.test/',
  'https://127.0.0.1/',
  'https://0x7f.1/',
  'https://2130706433/',
  'https://[::1]/',
  'https://[::ffff:10.0.0.1]/',
])('never connects to %s', async (url) => {
  answer = png;
  await expect(safeFetch(url, options)).rejects.toThrow();
  answer = redirect(url);
  await expect(safeFetch('https://good.test/', options)).rejects.toThrow();
  expect(connectedTo).toEqual(['93.184.215.14']);
});

it('follows a redirect to another public address, but not forever', async () => {
  answer = redirect('https://other.test/b.png');
  expect((await safeFetch('https://good.test/', options)).type).toBe('image/png');
  expect(connectedTo).toEqual(['93.184.215.14', names['other.test']![0]]);
  answer = (_req, res) => void res.writeHead(302, { location: '/again' }).end();
  await expect(safeFetch('https://good.test/', options)).rejects.toThrow('Too many redirects');
});

it('limits size, type, status, encoding and time', async () => {
  const get = () => safeFetch('https://good.test/', options);
  const send =
    (status: number, headers: Record<string, string>, body = 'x'): RequestListener =>
    (_req, res) =>
      void res.writeHead(status, { 'content-type': 'image/png', ...headers }).end(body);
  answer = send(200, {}, 'x'.repeat(100));
  expect((await get()).body).toHaveLength(100);
  answer = send(200, {}, 'x'.repeat(101));
  await expect(get()).rejects.toThrow('too large');
  answer = send(200, { 'content-type': 'text/html' });
  await expect(get()).rejects.toThrow('type of file');
  answer = send(404, {});
  await expect(get()).rejects.toThrow('404');
  answer = send(200, { 'content-encoding': 'gzip' });
  await expect(get()).rejects.toThrow('Compressed');
  answer = () => {};
  await expect(get()).rejects.toThrow();
  answer = (_req, res) =>
    void res.writeHead(200, { 'content-type': 'image/png', 'content-length': '50' }).write('part');
  await expect(get()).rejects.toThrow();
});

it('posts JSON without following a redirect', async () => {
  answer = async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    res.writeHead(200, { 'content-type': 'image/png' }).end(`${req.method} ${body}`);
  };
  const post = () => safeFetch('https://good.test/', { ...options, json: { a: 1 } });
  expect((await post()).body.toString()).toBe('POST {"a":1}');
  answer = redirect('https://other.test/');
  await expect(post()).rejects.toThrow('302');
});
