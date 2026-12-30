import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type pg from 'pg';
import { type Address, hashTypedData, type Hex, type TypedDataDefinition } from 'viem';
import type { Chain } from './chain.ts';
import type { ClientInfo } from './clients/index.ts';
import { countHit, HttpError } from './http.ts';
import { accepted, readAddress, readSignature } from './login.ts';

const MAX_LIFE_MS = 24 * 3600_000 + 60_000; // a day for contract wallets, and a minute for clocks

export interface Summary {
  title: string;
  lines: { label: string; value: string }[];
  /** Where the signer can read everything, on the client's own site. */
  detailsUrl?: string;
}
export interface SignRequest {
  id: string;
  clientId: string;
  actor: Address;
  typedData: TypedDataDefinition;
  summary: Summary;
  returnUrl: string;
  expiresAt: Date;
  expired: boolean;
  signature: Hex | null;
  signedAt: Date | null;
}

/** Messages another service asks a signed-in wallet to approve. */
export function createSignRequests(o: { pool: pg.Pool; chain: Chain; chainId: number }) {
  /**
   * Only the client's own messages, so a stolen client secret cannot ask for a token approval. And nothing
   * besides them: the page would show an extra field, but the signature would not cover it.
   */
  function readTypedData({ name, signs }: ClientInfo, value: unknown): TypedDataDefinition {
    const data = value as TypedDataDefinition;
    const type: unknown = data?.primaryType;
    const known = signs && typeof type === 'string' && Object.hasOwn(signs.messages, type);
    const fields = known ? signs.messages[type]! : [];
    const wanted = known && {
      domain: { ...signs.domain, chainId: o.chainId },
      types: { [type]: fields },
      primaryType: type,
      message: data.message,
    };
    if (!wanted || !isDeepStrictEqual(data, wanted))
      throw new HttpError(400, `typedData: not a message of the ${name} on this chain`);
    try {
      hashTypedData(data); // refuses missing and wrong values
      if (Object.keys(data.message!).length === fields.length) return data;
    } catch {
      // answered below
    }
    throw new HttpError(400, 'typedData: the message has wrong fields');
  }

  return {
    async create(client: ClientInfo, body: Record<string, unknown>): Promise<string> {
      const { id: clientId, origin } = client;
      const onSite = (field: string, value: unknown) => {
        if (typeof value !== 'string' || !URL.canParse(value) || new URL(value).origin !== origin)
          throw new HttpError(400, `${field}: must be an address on ${origin}`);
        return value;
      };
      const actor = readAddress(body.actor);
      const typedData = readTypedData(client, body.typedData);
      const summary = readSummary(body.summary, onSite);
      const returnUrl = onSite('returnUrl', body.returnUrl);
      const expiresAt = new Date(typeof body.expiresAt === 'string' ? body.expiresAt : NaN);
      const left = expiresAt.getTime() - Date.now();
      if (!(left > 0 && left <= MAX_LIFE_MS))
        throw new HttpError(400, 'expiresAt: must be an ISO time within the next 24 hours');
      // They stay for up to two days, so whoever has the client's secret could fill the disk and end all logins.
      // The wallet comes first: one that asks too often must not use up what is there for all.
      const refusal = 'Too many requests to sign.';
      await countHit(o.pool, `sign-request:${clientId}:${actor}`, 60, refusal);
      await countHit(o.pool, `sign-request:${clientId}`, 300, refusal);
      const id = randomBytes(32).toString('base64url');
      await o.pool.query(
        `INSERT INTO sign_requests (id, client_id, actor, typed_data, summary, return_url, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)`,
        [id, clientId, actor, typedData, summary, returnUrl, expiresAt],
      );
      return id;
    },

    async find(id: string): Promise<SignRequest | null> {
      const { rows } = await o.pool.query<SignRequest>(
        `SELECT id, client_id AS "clientId", actor, typed_data AS "typedData", summary,
           return_url AS "returnUrl", expires_at AS "expiresAt", expires_at <= now() AS expired,
           signature, signed_at AS "signedAt"
         FROM sign_requests WHERE id = $1`,
        [id],
      );
      return rows[0] ?? null;
    },

    async sign(request: SignRequest, value: unknown): Promise<void> {
      const signature = readSignature(value);
      const { actor: address, typedData } = request;
      accepted(await o.chain.verifyTypedData({ address, typedData, signature }));
      const { rowCount } = await o.pool.query(
        `UPDATE sign_requests SET signature = $2, signed_at = now()
         WHERE id = $1 AND signature IS NULL AND expires_at > now()`,
        [request.id, signature],
      );
      if (!rowCount)
        throw new HttpError(
          409,
          'This request has expired or was already signed. Go back and check.',
        );
    },
  };
}

function readSummary(value: unknown, onSite: (field: string, v: unknown) => string): Summary {
  const s = value as Summary;
  const text = (v: unknown, max: number) => typeof v === 'string' && !!v.trim() && v.length <= max;
  if (
    !text(s?.title, 200) ||
    !Array.isArray(s.lines) ||
    s.lines.length > 50 ||
    !s.lines.every((l) => text(l?.label, 100) && text(l.value, 2000))
  )
    throw new HttpError(400, 'summary: needs a title and lines of label and value');
  return {
    title: s.title,
    lines: s.lines.map(({ label, value }) => ({ label, value })),
    ...(s.detailsUrl === undefined ? {} : { detailsUrl: onSite('detailsUrl', s.detailsUrl) }),
  };
}
