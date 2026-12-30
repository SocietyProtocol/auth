import { randomBytes } from 'node:crypto';
import type { Chain, SignatureCheck } from './chain.ts';
import type pg from 'pg';
import { type Address, getAddress, type Hex, isAddress, isHex } from 'viem';
import { createSiweMessage } from 'viem/siwe';
import { HttpError } from './http.ts';

const LIFE_MS = 5 * 60_000;
const MAX_SIGNATURE_BYTES = 16 * 1024;

export interface Signer {
  address: Address;
  kind: 'eoa' | 'contract';
}

/** Sign-in with a wallet (EIP-4361). `purpose` ties a message to the page that asked for it. */
export function createLogins(o: { pool: pg.Pool; chain: Chain; chainId: number; origin: URL }) {
  return {
    async begin(purpose: string, address: unknown): Promise<{ nonce: string; message: string }> {
      const account = readAddress(address);
      const nonce = randomBytes(16).toString('hex');
      const issuedAt = new Date();
      const expirationTime = new Date(issuedAt.getTime() + LIFE_MS);
      const message = createSiweMessage({
        address: account,
        chainId: o.chainId,
        domain: o.origin.host,
        uri: o.origin.origin,
        version: '1',
        statement: 'Sign in to Society Protocol. This is free and sends no transaction.',
        nonce,
        issuedAt,
        expirationTime,
      });
      await o.pool.query(
        `INSERT INTO login_nonces (nonce, interaction, message, address, expires_at)
         VALUES ($1, $2, $3, $4, $5)`,
        [nonce, purpose, message, account, expirationTime],
      );
      return { nonce, message };
    },

    /** Checks the signature against the stored message, never one from the browser. Works once. */
    async finish(purpose: string, nonce: unknown, signature: unknown): Promise<Signer> {
      const signed = readSignature(signature);
      const { rows } = await o.pool.query<{ message: string; address: Address }>(
        `SELECT message, address FROM login_nonces
         WHERE nonce = $1 AND interaction = $2 AND used_at IS NULL AND expires_at > now()`,
        [String(nonce), purpose],
      );
      const saved = rows[0];
      if (!saved) throw expired();
      const check = await o.chain.verifyMessage({ ...saved, signature: signed });
      const kind = accepted(check);
      const { rowCount } = await o.pool.query(
        `UPDATE login_nonces SET used_at = now()
         WHERE nonce = $1 AND used_at IS NULL AND expires_at > now()`,
        [String(nonce)],
      );
      if (!rowCount) throw expired();
      return { address: saved.address, kind };
    },
  };
}

const expired = () => new HttpError(400, 'This sign-in request has expired. Please try again.');

export function readAddress(value: unknown): Address {
  if (typeof value !== 'string' || !isAddress(value, { strict: false }))
    throw new HttpError(400, 'This is not a wallet address.');
  return getAddress(value);
}

export function readSignature(value: unknown): Hex {
  if (!isHex(value) || value.length % 2 || value.length > 2 + 2 * MAX_SIGNATURE_BYTES)
    throw new HttpError(400, 'This is not a signature.');
  return value;
}

/** Turns "no" and "could not check" into different messages. */
export function accepted(check: SignatureCheck): Signer['kind'] {
  if (check.result === 'unknown')
    throw new HttpError(503, 'We could not check your wallet right now. Try again in a minute.');
  if (check.result === 'invalid')
    throw new HttpError(400, 'This signature does not match the wallet. Please try again.');
  return check.kind;
}
