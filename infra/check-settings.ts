import { readFileSync } from 'node:fs';
import { migrateSettings, serviceSettings } from '../src/config.ts';

/** settings.txt is what the owner fills in and the deploy checks. It must name exactly what the service reads. */
const services = { auth: serviceSettings(), migrate: migrateSettings };
interface Field {
  safeParse(value: unknown): { success: boolean };
}
// Set by compose.yml or in the image
const fixed = new Set(['PORT', 'TRUSTED_PROXIES']);
const problems: string[] = [];

const lines = readFileSync(new URL('release/settings.txt', import.meta.url), 'utf8')
  .split('\n')
  .filter((l) => l && !l.startsWith('#'));
const listed = new Map(lines.map((l) => [l.replace('?', ''), !l.endsWith('?')]));
const used = new Set(['cloudflared/TUNNEL_TOKEN', 'postgres/POSTGRES_PASSWORD']);
for (const [service, schema] of Object.entries(services))
  for (const [name, field] of Object.entries<Field>(schema.shape)) {
    if (fixed.has(name)) continue;
    const key = [`common/${name}`, `${service}/${name}`].find((k) => listed.has(k));
    if (!key) problems.push(`${service} reads ${name}, which is not listed`);
    else {
      used.add(key);
      if (!field.safeParse(undefined).success && !listed.get(key))
        problems.push(`${key} must not have a "?"`);
    }
  }
for (const key of listed.keys())
  if (!used.has(key)) problems.push(`${key} is listed, but nothing reads it`);

if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
