import {
  type Address,
  type Hex,
  type PublicClient,
  type TypedDataDefinition,
  BaseError,
  ExecutionRevertedError,
  createPublicClient,
  encodeDeployData,
  encodeFunctionData,
  erc1271Abi,
  erc6492SignatureValidatorAbi,
  erc6492SignatureValidatorByteCode,
  getAddress,
  hashMessage,
  hashTypedData,
  http,
  isAddress,
  isAddressEqual,
  isHex,
  pad,
  recoverAddress,
  size,
  zeroAddress,
} from 'viem';

export interface ChainOptions {
  chainId: number;
  /** Tried in order. */
  rpcUrls: string[];
  timeoutMs?: number;
}

/**
 * `contract` whenever the wallet's own key did not sign, also for a normal wallet with EIP-7702
 * code: what that code accepts can change, so the shorter contract wallet limits apply.
 */
export type SignatureCheck =
  | { result: 'valid'; kind: 'eoa' | 'contract'; blockNumber: bigint | null }
  | { result: 'invalid' }
  | { result: 'unknown'; reason: string }; // the chain could not be asked

export interface Chain {
  /** Key recovery first, then EIP-1271/6492. `ccipRead` is always off. */
  verifyMessage(a: { address: Address; message: string; signature: Hex }): Promise<SignatureCheck>;
  verifyTypedData(a: {
    address: Address;
    typedData: TypedDataDefinition;
    signature: Hex;
  }): Promise<SignatureCheck>;
}

const MAX_SIGNATURE_BYTES = 16 * 1024;
const MAX_BLOCK_AGE_SECONDS = 10 * 60;
/** anvil makes a block only when there is a transaction, so its last block may be old. */
const LOCAL_CHAIN = 31337;
/** What isValidSignature returns for a good signature, as the full word. */
const EIP1271_VALID = pad('0x1626ba7e', { dir: 'right', size: 32 });

/** Checks signatures of normal and contract wallets. The wiki has a copy of `verify`: a fix belongs in both repos. */
export function createChain({ chainId, rpcUrls, timeoutMs = 5000 }: ChainOptions): Chain {
  // No retries: the next RPC is the retry.
  const clients = rpcUrls.map((url) =>
    createPublicClient({
      transport: http(url, { timeout: timeoutMs, retryCount: 0 }),
      ccipRead: false,
    }),
  );

  /** Throws unless the RPC is on our chain and up to date. Returns its latest block number. */
  async function healthyBlock(client: PublicClient): Promise<bigint> {
    const [id, block] = await Promise.all([client.getChainId(), client.getBlock()]);
    if (id !== chainId) throw new Error('RPC is on another chain');
    const age = Date.now() / 1000 - Number(block.timestamp);
    if (chainId !== LOCAL_CHAIN && age > MAX_BLOCK_AGE_SECONDS) throw new Error('RPC is behind');
    return block.number;
  }

  async function verify(address: Address, hash: Hex, signature: Hex): Promise<SignatureCheck> {
    // The zero address must go: a failed recovery inside a contract also gives zero.
    if (!isAddress(address, { strict: false }) || isAddressEqual(address, zeroAddress))
      return { result: 'invalid' };
    if (!isHex(signature) || size(signature) > MAX_SIGNATURE_BYTES) return { result: 'invalid' };

    const signer = await recoverAddress({ hash, signature }).catch(() => zeroAddress);
    if (isAddressEqual(signer, address)) return { result: 'valid', kind: 'eoa', blockNumber: null };

    let refused = false;
    for (const client of clients) {
      try {
        const blockNumber = await healthyBlock(client);
        // viem refuses an address whose upper and lower case do not match its checksum.
        const check = { address: getAddress(address), hash, signature, blockNumber };
        if (await contractAccepts(client, check))
          return { result: 'valid', kind: 'contract', blockNumber };
        refused = true;
      } catch {
        // ask the next one
      }
    }
    return refused
      ? { result: 'invalid' }
      : { result: 'unknown', reason: 'The blockchain could not be reached' };
  }

  return {
    verifyMessage: ({ address, message, signature }) =>
      verify(address, hashMessage(message), signature),
    verifyTypedData: ({ address, typedData, signature }) =>
      verify(address, hashTypedData(typedData), signature),
  };
}

/**
 * EIP-1271 and EIP-6492. viem's own verifyMessage is not used because it answers `false` for a
 * failed RPC too. Here only a real "no" or a revert is `false`; anything else throws.
 */
async function contractAccepts(
  client: PublicClient,
  a: { address: Address; hash: Hex; signature: Hex; blockNumber: bigint },
): Promise<boolean> {
  try {
    if (a.signature === '0x') {
      // A Safe that approved the message on chain. The universal validator cannot take an empty signature.
      const { data } = await client.call({
        to: a.address,
        data: encodeFunctionData({ abi: erc1271Abi, args: [a.hash, '0x'] }),
        blockNumber: a.blockNumber,
      });
      // The whole word: the start alone is also what an address that echoes its input returns.
      return data?.startsWith(EIP1271_VALID) ?? false;
    }
    const { data } = await client.call({
      data: encodeDeployData({
        abi: erc6492SignatureValidatorAbi,
        bytecode: erc6492SignatureValidatorByteCode,
        args: [a.address, a.hash, a.signature],
      }),
      blockNumber: a.blockNumber,
    });
    if (!data) throw new Error('The validator gave no answer');
    return data === '0x01';
  } catch (e) {
    if (e instanceof BaseError && e.walk((x) => x instanceof ExecutionRevertedError)) return false;
    throw e;
  }
}
