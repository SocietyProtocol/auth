import type pg from 'pg';
import { type Adapter, errors, type Payload } from 'oidc-provider';

/** Keeps oidc-provider's sessions, codes, tokens and grants in Postgres. */
export const createAdapter =
  (pool: pg.Pool) =>
  (model: string): Adapter => {
    async function find(column: 'id' | 'uid', value: string): Promise<Payload | undefined> {
      if (value.includes('\0')) return undefined; // Postgres refuses to look for it
      const { rows } = await pool.query<{ payload: Payload; consumed_at: Date | null }>(
        `SELECT payload, consumed_at FROM oidc_payloads
         WHERE model = $1 AND ${column} = $2 AND (expires_at IS NULL OR expires_at > now())`,
        [model, value],
      );
      const row = rows[0];
      return row && { ...row.payload, ...(row.consumed_at ? { consumed: true } : {}) };
    }
    return {
      find: (id) => find('id', id),
      findByUid: (uid) => find('uid', uid),
      findByUserCode: async () => undefined, // device login is off
      async upsert(id, payload, expiresIn) {
        await pool.query(
          `INSERT INTO oidc_payloads (model, id, payload, grant_id, uid, expires_at)
           VALUES ($1, $2, $3, $4, $5, now() + make_interval(secs => $6))
           ON CONFLICT (model, id) DO UPDATE SET payload = excluded.payload,
             grant_id = excluded.grant_id, uid = excluded.uid, expires_at = excluded.expires_at`,
          [model, id, payload, payload.grantId, payload.uid, expiresIn],
        );
      },
      async consume(id) {
        const { rowCount } = await pool.query(
          'UPDATE oidc_payloads SET consumed_at = now() WHERE model = $1 AND id = $2 AND consumed_at IS NULL',
          [model, id],
        );
        // Two requests at the same moment both saw an unused code.
        if (!rowCount) throw new errors.InvalidGrant('already used');
      },
      async destroy(id) {
        await pool.query('DELETE FROM oidc_payloads WHERE model = $1 AND id = $2', [model, id]);
      },
      async revokeByGrantId(grantId) {
        await pool.query('DELETE FROM oidc_payloads WHERE model = $1 AND grant_id = $2', [
          model,
          grantId,
        ]);
      },
    };
  };

/** Moves the end of a session without touching its id, which a login may be changing right now. */
export async function extendSession(pool: pg.Pool, uid: string, seconds: number): Promise<void> {
  await pool.query(
    `UPDATE oidc_payloads SET expires_at = now() + make_interval(secs => $2),
       payload = jsonb_set(payload, '{exp}', to_jsonb(floor(extract(epoch FROM now()))::bigint + $2::int))
     WHERE model = 'Session' AND uid = $1 AND expires_at > now()`,
    [uid, seconds],
  );
}
