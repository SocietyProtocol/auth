import { z } from 'zod';
import { type Client, type ClientInfo, CLIENTS } from './clients/index.ts';

const list = z
  .string()
  .default('')
  .transform((s) =>
    s
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean),
  );
const url = z.url({ protocol: /^https?$/ });
const secret = z.string().min(32);
const APP_ENV = z.enum(['local', 'staging', 'production']);

const service = z.object({
  APP_ENV,
  LOG_LEVEL: z.string().default('info'),
  CHAIN_ID: z.coerce.number().int(),
  RPC_URLS: list.pipe(z.array(url).min(1)),
  AUTH_ORIGIN: url,
  PORT: z.coerce.number().default(14100),
  TRUSTED_PROXIES: z.coerce.number().int().min(0).max(5).optional(), // in front of this service; needed to read visitor addresses
  AUTH_DATABASE_URL: z.string(),
  AUTH_SIGNING_KEYS: z.string(), // JWKS with private RS256 keys, newest first
  AUTH_COOKIE_KEYS: list.pipe(z.array(secret).min(1)), // without one, cookies are not signed
  WALLETCONNECT_PROJECT_ID: z.string().optional(),
  ENS_RPC_URL: url.optional(),
  PROFILE_GATEWAY_URL: url.optional(),
  PROFILE_GATEWAY_TOKEN: z.string().optional(),
});
const originOf = (c: Client) => `${c.setting}_ORIGIN`;
const secretOf = (c: Client) => `${c.setting}_CLIENT_SECRET`;

/** All settings of the service, with those of its clients. */
export const serviceSettings = (clients = CLIENTS) =>
  z.object({
    // As a plain object, or the other settings would lose their types
    ...(Object.fromEntries(
      clients.flatMap((c) => [
        [originOf(c), c.required ? url : url.optional()],
        [secretOf(c), c.required ? secret : secret.optional()],
      ]),
    ) as object),
    ...service.shape,
  });
export const migrateSettings = z.object({ APP_ENV, AUTH_OWNER_DATABASE_URL: z.string() });

export type Config = z.output<typeof service> & { clients: ClientInfo[] };
type Env = Record<string, string | undefined>;

const CHAIN_FOR = { local: 31337, staging: 11155111, production: 1 } as const;
const LOCAL_HOST = /(^|\.)(localhost|test|local|internal)$|^127\.|^\[?::1\]?$|^10\.|^192\.168\./;

export class ConfigError extends Error {
  override name = 'ConfigError';
}

/** The settings of the service, checked. Clients without settings are not in the list. */
export function loadConfig(env: Env = process.env, known = CLIENTS): Config {
  const c = parse('auth', serviceSettings(known), env);
  const settings = c as Record<string, unknown>;
  const problems = refusals(settings, c.APP_ENV);
  if (c.CHAIN_ID !== CHAIN_FOR[c.APP_ENV])
    problems.push(`CHAIN_ID must be ${CHAIN_FOR[c.APP_ENV]} in ${c.APP_ENV}`);
  // Without the right number everyone shares one rate limit, or anyone can make up an address.
  if (c.APP_ENV !== 'local' && c.TRUSTED_PROXIES === undefined)
    problems.push('TRUSTED_PROXIES is required');
  const clients: ClientInfo[] = [];
  for (const client of known) {
    const origin = settings[originOf(client)] as string | undefined;
    const secret = settings[secretOf(client)] as string | undefined;
    if (origin && secret) clients.push({ ...client, origin: new URL(origin).origin, secret });
    // With only one of them the client would be left out without a word, and nobody could sign in there.
    else if (origin || secret)
      problems.push(`Set both ${originOf(client)} and ${secretOf(client)}, or neither`);
  }
  stopOn('auth', problems);
  return { ...c, clients };
}

export function loadMigrateConfig(env: Env = process.env): z.output<typeof migrateSettings> {
  const c = parse('migrate', migrateSettings, env);
  stopOn('migrate', refusals(c, c.APP_ENV));
  return c;
}

function parse<T extends z.ZodType>(name: string, schema: T, env: Env): z.output<T> {
  const present = Object.fromEntries(
    Object.entries(env).filter(([, v]) => v !== undefined && v !== ''),
  );
  const parsed = schema.safeParse(present);
  if (parsed.success) return parsed.data;
  const names = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
  throw new ConfigError(`Bad settings for ${name}:\n  ${names.join('\n  ')}`);
}

/**
 * Outside `local`: no sample secrets, plain http or local addresses, so a test setting can never reach production.
 */
function refusals(settings: Record<string, unknown>, environment: string): string[] {
  const problems: string[] = [];
  if (environment === 'local') return problems;
  for (const [name, value] of Object.entries(settings)) {
    for (const v of Array.isArray(value) ? value : [value]) {
      if (typeof v !== 'string') continue;
      if (/local-only|sample|changeme|example/i.test(v))
        problems.push(`${name} has a sample value`);
      if (/^(https?|postgres(ql)?):/i.test(v)) {
        const u = URL.parse(v); // new URL() would put the password in its error
        if (!u) {
          problems.push(`${name} is not a valid address`);
          continue;
        }
        if (u.protocol === 'http:') problems.push(`${name} must use https`);
        if (LOCAL_HOST.test(u.hostname)) problems.push(`${name} points to a local address`);
      }
    }
  }
  return problems;
}

function stopOn(name: string, problems: string[]): void {
  if (problems.length)
    throw new ConfigError(`Refusing to start ${name}:\n  ${problems.join('\n  ')}`);
}
