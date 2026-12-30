import { readFileSync } from 'node:fs';
import {
  type Abi,
  type Address,
  type Hex,
  type LocalAccount,
  type SignableMessage,
  type TypedDataDefinition,
  createTestClient,
  defineChain,
  encodeFunctionData,
  hashMessage,
  hashTypedData,
  http,
  parseEther,
  publicActions,
  serializeErc6492Signature,
  walletActions,
} from 'viem';
import { mnemonicToAccount } from 'viem/accounts';
import { startAnvil } from './anvil.ts';
import { startRpcProxy } from './rpc-proxy.ts';

/** Not from viem/chains, which loads the settings of hundreds of chains and takes half a second in every test file. */
const ANVIL = defineChain({
  id: 31_337,
  name: 'Anvil',
  nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [] } }, // always given
});

export interface TestWallet {
  address: Address;
  signMessage(a: { message: SignableMessage }): Promise<Hex>;
  signTypedData(a: TypedDataDefinition): Promise<Hex>;
}

export interface TestChain {
  rpcUrl: string;
  /** Deploys the contract wallets. A contract that is no wallet itself. */
  factory: Address;
  stop(): Promise<void>;
  /** Normal wallets with test ether for n = 0 to 9. The same on every start. */
  wallet(n: number): LocalAccount;
  /** `approve` marks a hash as approved on chain; an empty signature is then valid for it. */
  contractWallet(owner: LocalAccount): Promise<TestWallet & { approve(hash: Hex): Promise<void> }>;
  /** Not on chain yet, so it signs with ERC-6492. */
  undeployedContractWallet(owner: LocalAccount): Promise<TestWallet>;
  /** While on, `rpcUrl` drops every connection. The functions here keep working. */
  breakRpc(on: boolean): void;
}

type Artifact = { abi: Abi; bytecode: Hex };
const artifact = (name: string): Artifact =>
  JSON.parse(readFileSync(new URL(`./artifacts/${name}.json`, import.meta.url), 'utf8'));

// The well-known public test phrase. Never holds anything.
const PHRASE = 'test test test test test test test test test test test junk';
const DEPLOYER: Address = '0x00000000000000000000000000000000000de901';
export async function startChain(): Promise<TestChain> {
  const node = await startAnvil();
  try {
    return await deploy(node);
  } catch (e) {
    await node.stop();
    throw e;
  }
}

async function deploy(node: Awaited<ReturnType<typeof startAnvil>>): Promise<TestChain> {
  const client = createTestClient({
    account: DEPLOYER,
    chain: ANVIL,
    mode: 'anvil',
    transport: http(node.url),
    pollingInterval: 20,
  })
    .extend(publicActions)
    .extend(walletActions);
  await client.impersonateAccount({ address: DEPLOYER });
  await client.setBalance({ address: DEPLOYER, value: parseEther('10000') });

  // One at a time: anvil gives two transactions sent together the same nonce.
  let last: Promise<unknown> = Promise.resolve();
  const mine = (submit: () => Promise<Hex>) => {
    const next = last.then(async () => {
      const receipt = await client.waitForTransactionReceipt({ hash: await submit() });
      if (receipt.status !== 'success') throw new Error('Test transaction failed');
      return receipt;
    });
    last = next.catch(() => {});
    return next;
  };
  const send = (name: string, address: Address, functionName: string, args: unknown[]) =>
    mine(() => client.writeContract({ abi: artifact(name).abi, address, functionName, args }));
  const { contractAddress } = await mine(() =>
    client.deployContract(artifact('TestWalletFactory')),
  );
  const factory = contractAddress!;

  const walletAddress = async (owner: LocalAccount, salt: bigint) =>
    (await client.readContract({
      address: factory,
      abi: artifact('TestWalletFactory').abi,
      functionName: 'addressOf',
      args: [owner.address, salt],
    })) as Address;
  const signer = (address: Address, sign: (hash: Hex) => Promise<Hex>): TestWallet => ({
    address,
    signMessage: ({ message }) => sign(hashMessage(message)),
    signTypedData: (typedData) => sign(hashTypedData(typedData)),
  });

  const rpc = await startRpcProxy(node.url);
  return {
    rpcUrl: rpc.url,
    factory,
    breakRpc: rpc.break,
    async stop() {
      await rpc.stop();
      await node.stop();
    },
    wallet: (n) => mnemonicToAccount(PHRASE, { addressIndex: n }),
    async contractWallet(owner) {
      await send('TestWalletFactory', factory, 'deploy', [owner.address, 0n]);
      const address = await walletAddress(owner, 0n);
      return {
        ...signer(address, (hash) => owner.sign!({ hash })),
        approve: async (hash) => void (await send('TestWallet', address, 'approve', [hash])),
      };
    },
    async undeployedContractWallet(owner) {
      const data = encodeFunctionData({
        abi: artifact('TestWalletFactory').abi,
        functionName: 'deploy',
        args: [owner.address, 1n],
      });
      return signer(await walletAddress(owner, 1n), async (hash) =>
        serializeErc6492Signature({
          address: factory,
          data,
          signature: await owner.sign!({ hash }),
        }),
      );
    },
  };
}
