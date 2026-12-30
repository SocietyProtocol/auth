import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

type Request = { method: string; params: unknown[] };
export type Answer =
  { result: unknown } | { error: { code: number; message: string; data?: string } };

/** An RPC that answers as told. */
export async function startFakeRpc(answer: (request: Request) => Promise<Answer> | Answer) {
  const server = createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const request = JSON.parse(body);
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...(await answer(request)) }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    stop: () => {
      server.closeAllConnections();
      return new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export async function forward(url: string, request: Request): Promise<Answer> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...request }),
  });
  return (await res.json()) as Answer;
}
