import { setTimeout as sleep } from 'node:timers/promises';
import {
  type Address,
  type CcipRequestParameters,
  type PublicClient,
  createPublicClient,
  defineChain,
  http,
  isHex,
} from 'viem';
import { normalize } from 'viem/ens';
import { safeFetch } from './safe-fetch.ts';

const TOTAL_MS = 6000;

/** What names need of it. viem/chains has it too, but loads the settings of hundreds of chains with it. */
export const mainnet = defineChain({
  id: 1,
  name: 'Ethereum',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [] } }, // always given
  contracts: {
    ensUniversalResolver: {
      address: '0xeeeeeeee14d718c2b47d9923deab1335e144eeee',
      blockCreated: 23_085_558,
    },
  },
});

/**
 * Names and avatars for display only, always from mainnet. `null` when there is none and also when
 * it could not be looked up in time.
 */
export function createEns(rpcUrl: string) {
  function lookUp(work: (client: PublicClient) => Promise<string | null>) {
    // A name can list hundreds of slow gateways. After the deadline no further one is asked.
    const deadline = AbortSignal.timeout(TOTAL_MS);
    const client = createPublicClient({
      chain: mainnet,
      transport: http(rpcUrl, { timeout: 3000, retryCount: 0 }),
      ccipRead: { request: (lookup) => askGateway(lookup, deadline) },
    });
    return Promise.race([work(client).catch(() => null), sleep(TOTAL_MS, null, { ref: false })]);
  }

  async function findName(client: PublicClient, address: Address) {
    const name = await client.getEnsName({ address });
    // Refuses look-alike and invisible characters.
    return name && normalize(name) === name ? name : null;
  }

  return {
    name: (address: Address) => lookUp((client) => findName(client, address)),
    /** An https address for `safeFetch`. Avatars stored as ipfs or NFT links are not followed. */
    avatar: (address: Address) =>
      lookUp(async (client) => {
        const name = await findName(client, address);
        // Not getEnsAvatar: that one fetches the user's address itself.
        const link = name && (await client.getEnsText({ name, key: 'avatar' }));
        return link && new URL(link).protocol === 'https:' ? link : null;
      }),
  };
}

/** ENS names can name their own gateways (EIP-3668), so these are addresses chosen by users too. */
async function askGateway({ data, sender, urls }: CcipRequestParameters, deadline: AbortSignal) {
  for (const url of urls) {
    if (deadline.aborted) break;
    try {
      const { body } = await safeFetch(
        url.replace('{sender}', sender.toLowerCase()).replace('{data}', data),
        {
          maxBytes: 1_000_000,
          timeoutMs: 3000,
          types: ['application/json'],
          json: url.includes('{data}') ? undefined : { data, sender },
        },
      );
      const answer = JSON.parse(body.toString()).data;
      if (isHex(answer)) return answer;
    } catch {
      // ask the next one
    }
  }
  throw new Error('No gateway answered');
}
