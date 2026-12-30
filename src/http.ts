import type pg from 'pg';
import type { Context } from 'oidc-provider';

/** An error whose message is meant for the person or service that asked. */
export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** Postgres stores neither a zero character nor half of an emoji, which is what cutting a text can leave. */
function storable(_key: string, value: unknown): unknown {
  if (typeof value !== 'string') return value;
  if (value.includes('\0')) throw new Error('zero character');
  return value.toWellFormed();
}

export async function readJson(
  ctx: Context,
  maxBytes = 64 * 1024,
): Promise<Record<string, unknown>> {
  if (!/^application\/json\b/i.test(ctx.get('content-type')))
    throw new HttpError(415, 'Send JSON.');
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of ctx.req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, 'This request is too large.');
    chunks.push(chunk);
  }
  try {
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString(), storable);
    if (body && typeof body === 'object' && !Array.isArray(body))
      return body as Record<string, unknown>;
  } catch {
    // answered below
  }
  throw new HttpError(400, 'The request could not be read.');
}

const WINDOW_SECONDS = 600;

/** Counts one hit per IP address. An IPv6 customer has a whole /64, so that counts as one address. */
export const limit = (pool: pg.Pool, ctx: Context, name: string, max: number, ip = ctx.ip) =>
  countHit(pool, `${name}:${ipBucket(ip)}`, max, 'Too many tries from your network.');

export async function countHit(
  pool: pg.Pool,
  bucket: string,
  max: number,
  refusal: string,
): Promise<void> {
  const { rows } = await pool.query<{ count: number }>(
    `INSERT INTO rate_counters (bucket, window_start, count)
     VALUES ($1, to_timestamp(floor(extract(epoch FROM now()) / $2::int) * $2::int), 1)
     ON CONFLICT (bucket, window_start) DO UPDATE SET count = rate_counters.count + 1
     RETURNING count`,
    [bucket, WINDOW_SECONDS],
  );
  if (rows[0]!.count > max) throw new HttpError(429, `${refusal} Wait ten minutes and try again.`);
}

export function ipBucket(ip: string): string {
  const v4 = ip.match(/^(?:::ffff:)?(\d+\.\d+\.\d+\.\d+)$/i);
  if (v4) return v4[1]!;
  const [head = '', tail] = ip.toLowerCase().split('::');
  const start = head.split(':').filter(Boolean);
  if (tail !== undefined) {
    const end = tail.split(':').filter(Boolean);
    while (start.length + end.length < 8) start.push('0');
    start.push(...end);
  }
  return `${start
    .slice(0, 4)
    .map((g) => parseInt(g, 16).toString(16))
    .join(':')}::/64`;
}
