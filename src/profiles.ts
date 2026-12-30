import { setTimeout as sleep } from 'node:timers/promises';
import type pg from 'pg';
import type { Address } from 'viem';
import type { createEns } from './ens.ts';
import { visible } from './html.ts';
import { safeFetch } from './safe-fetch.ts';

export type Ens = ReturnType<typeof createEns>;
type Image = { body: Buffer; type: string };

/** How long a login waits for names and pictures. A slower answer is there the next time. */
const LOGIN_WAIT_MS = 1000;
const FRESH = '10 minutes';
const IMAGE_CACHE_MS = 3600_000;
const IMAGE_CACHE_SIZE = 50;
const RASTER = ['image/png', 'image/jpeg', 'image/webp', 'image/gif', 'image/avif'];

/** Names and pictures, only for display. Nothing here decides who may do what. */
export function createProfiles(o: {
  pool: pg.Pool;
  ens?: Ens;
  gateway?: { url: string; token?: string };
  fetchImage?: typeof safeFetch;
}) {
  const { pool, ens, gateway, fetchImage = safeFetch } = o;
  const images = new Map<string, { at: number; image: Promise<Image | null> }>();

  async function refresh(address: Address): Promise<void> {
    const { rowCount } = await pool.query(
      `SELECT 1 FROM profiles WHERE address = $1 AND fetched_at > now() - $2::interval`,
      [address, FRESH],
    );
    if (rowCount) return;
    const [name, avatar, society] = await Promise.all([
      ens?.name(address),
      ens?.avatar(address),
      gateway && askGateway(gateway, address).catch(() => null),
    ]);
    await pool.query(
      `INSERT INTO profiles (address, name, ens, picture, fetched_at) VALUES ($1, $2, $3, $4, now())
       ON CONFLICT (address) DO UPDATE SET name = excluded.name, ens = excluded.ens,
         picture = excluded.picture, fetched_at = excluded.fetched_at`,
      [address, society?.name, name, society?.picture ?? avatar],
    );
  }

  return {
    /** Never fails and never takes much longer than a second. */
    async prepare(address: Address): Promise<void> {
      await Promise.race([
        refresh(address).catch(() => {}),
        sleep(LOGIN_WAIT_MS, undefined, { ref: false }),
      ]);
    },

    async read(address: string) {
      const { rows } = await pool.query<{
        name: string | null;
        ens: string | null;
        picture: string | null;
      }>('SELECT name, ens, picture FROM profiles WHERE address = $1', [address]);
      return rows[0] ?? { name: null, ens: null, picture: null };
    },

    /** Fetched here, so the owner of the picture does not learn who looks at it. */
    async image(address: string): Promise<Image | null> {
      const { picture } = await this.read(address);
      if (!picture) return null;
      const known = images.get(picture);
      if (known && Date.now() - known.at < IMAGE_CACHE_MS) return known.image;
      const image = fetchImage(picture, {
        maxBytes: 512 * 1024,
        timeoutMs: 5000,
        types: RASTER,
      }).catch(() => null);
      images.delete(picture);
      images.set(picture, { at: Date.now(), image });
      if (images.size > IMAGE_CACHE_SIZE) images.delete(images.keys().next().value!);
      return image;
    },
  };
}

/**
 * The query gateway only answers registered queries, compared letter by letter. This is its `Users`
 * document; change it only together with the gateway's registry.
 */
const USERS = `query Users($first: Int!, $skip: Int!, $orderBy: User_orderBy!, $orderDirection: OrderDirection!, $where: User_filter) {
  users(
    first: $first
    skip: $skip
    orderBy: $orderBy
    orderDirection: $orderDirection
    where: $where
  ) {
    id
    name
    bio
    imageUrl
    metadata {
      name
      bio
      imageUrl
    }
    profile {
      id
    }
  }
}`;

interface UserRow {
  name?: string | null;
  imageUrl?: string | null;
  metadata?: { name?: string | null; imageUrl?: string | null } | null;
  profile?: { id: string } | null;
}

async function askGateway({ url, token }: { url: string; token?: string }, address: Address) {
  const res = await fetch(url, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(3000),
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({
      operationName: 'Users',
      query: USERS,
      variables: {
        first: 1,
        skip: 0,
        orderBy: 'name',
        orderDirection: 'asc',
        where: { id: address.toLowerCase() },
      },
    }),
  });
  if (!res.ok) throw new Error(`The gateway answered ${res.status}`);
  const user = ((await res.json()) as { data?: { users?: UserRow[] } }).data?.users?.[0];
  if (!user?.profile) return null;
  const name = visible(user.name || user.metadata?.name || '')
    .trim()
    .slice(0, 80);
  return { name: name || null, picture: pictureUrl(user.imageUrl || user.metadata?.imageUrl) };
}

function pictureUrl(value: string | null | undefined): string | null {
  const url = value?.trim().replace(/^ipfs:\/\/(ipfs\/)?/, 'https://ipfs.io/ipfs/');
  return url && URL.canParse(url) && new URL(url).protocol === 'https:' ? url : null;
}
