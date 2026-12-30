import assert from 'node:assert/strict';
import { loadConfig } from './config.ts';

// The last look before a new version counts as live, run next to the service with the same settings: "ready" only means
// that it reaches its database. Here it must also know its own address and its signing key, and start a sign-in for each
// client.
const { PORT, AUTH_ORIGIN, clients } = loadConfig();
const ask = (path: string) =>
  fetch(`http://127.0.0.1:${PORT}${path}`, {
    redirect: 'manual',
    signal: AbortSignal.timeout(10_000),
  });

const { issuer, jwks_uri } = await (await ask('/.well-known/openid-configuration')).json();
assert.equal(issuer, new URL(AUTH_ORIGIN).origin, 'It gives another address than AUTH_ORIGIN');
const { keys } = await (await ask(new URL(jwks_uri).pathname)).json();
assert.ok(
  keys.length && keys.every((key: JsonWebKey) => key.n && !key.d),
  'Its public keys are wrong',
);
for (const { id, name, origin, callback } of clients) {
  const query = new URLSearchParams({
    client_id: id,
    redirect_uri: origin + callback,
    response_type: 'code',
    scope: 'openid profile',
    code_challenge: 'c'.repeat(43),
    code_challenge_method: 'S256',
  });
  const login = await ask(`/auth?${query}`);
  assert.match(
    login.headers.get('location') ?? '',
    /\/login\//,
    `It does not start a sign-in for the ${name}`,
  );
}
