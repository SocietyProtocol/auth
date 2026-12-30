import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';

/** Passes everything to anvil until it is told to break; then it drops every connection. */
export async function startRpcProxy(target: string) {
  let broken = false;
  const server = createServer((req, res) => {
    if (broken) return void req.socket.destroy();
    const { method, headers } = req;
    const forward = request(target, { method, headers }, (answer) => {
      res.writeHead(answer.statusCode!, answer.headers);
      answer.pipe(res);
    });
    forward.on('error', () => res.destroy());
    req.pipe(forward);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    break: (on: boolean) => void (broken = on),
    stop: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}
