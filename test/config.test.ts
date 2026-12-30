import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, loadMigrateConfig } from '../src/config.ts';

const key = 'k'.repeat(40);
const good = {
  APP_ENV: 'production',
  AUTH_ORIGIN: 'https://auth.outpost.org',
  WIKI_ORIGIN: 'https://wiki.outpost.org',
  WIKI_CLIENT_SECRET: key,
  CHAIN_ID: '1',
  RPC_URLS: 'https://rpc.outpost.org',
  AUTH_DATABASE_URL: 'postgres://db.outpost.org/auth',
  AUTH_SIGNING_KEYS: '{"keys":[]}',
  AUTH_COOKIE_KEYS: key,
  TRUSTED_PROXIES: '1',
};
const environments = {
  production: good,
  staging: { ...good, APP_ENV: 'staging', CHAIN_ID: '11155111' },
};
// Staging is open to everyone too, so it refuses the same things.
describe.each(Object.entries(environments))('%s settings', (name, good) => {
  it('accepts real values', () => expect(loadConfig(good).APP_ENV).toBe(name));
  it.each([
    ['test chain', { CHAIN_ID: '31337' }],
    ['local RPC', { RPC_URLS: 'https://rpc.outpost.org,http://localhost:8545' }],
    ['no RPC', { RPC_URLS: '' }],
    ['an RPC without https', { RPC_URLS: 'HTTP://rpc.outpost.org' }],
    ['an RPC that is not an address', { RPC_URLS: 'rpc.outpost.org' }],
    ['local database', { AUTH_DATABASE_URL: 'postgres://auth:pw@127.0.0.1:15435/auth' }],
    ['a broken database address', { AUTH_DATABASE_URL: 'postgres://auth:pw@db:port/auth' }],
    ['local origin', { AUTH_ORIGIN: 'https://auth.outpost.localhost' }],
    ['a client on the network inside', { WIKI_ORIGIN: 'http://wiki:14200' }],
    ['sample secret', { WIKI_CLIENT_SECRET: 'local-only-' + key }],
    ['missing setting', { WIKI_CLIENT_SECRET: undefined }],
    ['the chain of the other environment', { CHAIN_ID: good.CHAIN_ID === '1' ? '11155111' : '1' }],
  ])('refuses %s', (_, bad) => expect(() => loadConfig({ ...good, ...bad })).toThrow(ConfigError));

  it('refuses a login service without strong cookie keys', () => {
    const AUTH_COOKIE_KEYS = `${key},${key}`;
    expect(loadConfig({ ...good, AUTH_COOKIE_KEYS }).AUTH_COOKIE_KEYS).toEqual([key, key]);
    for (const AUTH_COOKIE_KEYS of ['', ' , ', `${key},short`])
      expect(() => loadConfig({ ...good, AUTH_COOKIE_KEYS })).toThrow('AUTH_COOKIE_KEYS');
    expect(() => loadConfig({ ...good, TRUSTED_PROXIES: '' })).toThrow('TRUSTED_PROXIES');
  });
  it('refuses a login service that knows only half of the forum', () => {
    const FORUM_ORIGIN = 'https://forum.outpost.org';
    for (const half of [{ FORUM_ORIGIN }, { FORUM_CLIENT_SECRET: key }])
      expect(() => loadConfig({ ...good, ...half })).toThrow('FORUM_CLIENT_SECRET');
    const both = loadConfig({ ...good, FORUM_ORIGIN, FORUM_CLIENT_SECRET: key });
    expect(both.clients[1]).toMatchObject({ origin: FORUM_ORIGIN, secret: key });
  });
  it('leaves out the forum when it has no settings, but never the wiki', () => {
    expect(loadConfig(good).clients.map((c) => c.id)).toEqual(['outpost-wiki']);
    expect(() => loadConfig({ ...good, WIKI_ORIGIN: '', WIKI_CLIENT_SECRET: '' })).toThrow(
      'WIKI_ORIGIN',
    );
  });
  it('checks the settings of the migrations too', () => {
    const at = (host: string) =>
      loadMigrateConfig({
        APP_ENV: name,
        AUTH_OWNER_DATABASE_URL: `postgres://auth_owner:${key}@${host}/auth`,
      });
    expect(at('postgres:5432').APP_ENV).toBe(name);
    expect(() => at('127.0.0.1')).toThrow(ConfigError);
  });
});
