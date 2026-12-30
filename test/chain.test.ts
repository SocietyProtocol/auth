import {
  type Hex,
  concatHex,
  createTestClient,
  encodeErrorResult,
  encodeFunctionData,
  hashMessage,
  http,
  parseAbi,
  serializeErc6492Signature,
  zeroAddress,
} from 'viem';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import { createChain } from '../src/chain.ts';
import { type Answer, forward, startFakeRpc } from './fake-rpc.ts';
import { startChain, type TestChain } from './kit/chain.ts';

let node: TestChain;
const cleanups: (() => Promise<void>)[] = [];
beforeAll(async () => {
  node = await startChain();
});
afterEach(async () => {
  node.breakRpc(false);
  for (const clean of cleanups.splice(0)) await clean();
});
afterAll(() => node.stop());

const NOWHERE = 'http://127.0.0.1:1';
const NO_CODE = '0x000000000000000000000000000000000000bad1';
const connect = (rpcUrls = [node.rpcUrl], options = {}) =>
  createChain({
    chainId: 31337,
    rpcUrls,
    ...options,
  });
/** The real chain, with some answers replaced. */
async function altered(change: (method: string, real: Answer) => Answer) {
  const rpc = await startFakeRpc(async (r) => change(r.method, await forward(node.rpcUrl, r)));
  cleanups.push(rpc.stop);
  return rpc.url;
}
const limited = () =>
  altered((method, real) =>
    method === 'eth_call' ? { error: { code: -32005, message: 'rate limited' } } : real,
  );

const message = 'Approve this';
const typedData = {
  domain: { name: 'Test', version: '1', chainId: 31337 },
  types: { Approve: [{ name: 'what', type: 'string' }] },
  primaryType: 'Approve',
  message: { what: 'this' },
} as const;

/** A contract wallet, because only its signatures need the chain. */
async function contractCheck() {
  const wallet = await node.contractWallet(node.wallet(1));
  return { address: wallet.address, message, signature: await wallet.signMessage({ message }) };
}

it('uses the next RPC, and says unknown when none is left', async () => {
  const check = await contractCheck();
  const ask = async (...urls: string[]) => (await connect(urls).verifyMessage(check)).result;
  expect(await ask(NOWHERE, await limited(), node.rpcUrl)).toBe('valid');
  expect(await ask(NOWHERE)).toBe('unknown');
  expect(await ask()).toBe('unknown');
  node.breakRpc(true);
  expect(await ask(node.rpcUrl)).toBe('unknown');
});

it('does not trust an RPC on another chain or one that is behind', async () => {
  const check = await contractCheck();
  const wrongChain = await altered((method, real) =>
    method === 'eth_chainId' ? { result: '0x1' } : real,
  );
  expect((await connect([wrongChain]).verifyMessage(check)).result).toBe('unknown');
  // Outside the local chain the age of the last block counts.
  const mainnet = { chainId: 1 };
  expect((await connect([wrongChain], mainnet).verifyMessage(check)).result).toBe('valid');
  const behind = await altered((method, real) => {
    if (method === 'eth_chainId') return { result: '0x1' };
    if (method !== 'eth_getBlockByNumber' || !('result' in real)) return real;
    const timestamp = `0x${(Math.floor(Date.now() / 1000) - 3600).toString(16)}`;
    return { result: { ...(real.result as object), timestamp } };
  });
  expect((await connect([behind], mainnet).verifyMessage(check)).result).toBe('unknown');
});

it('gives up on an RPC that does not answer', async () => {
  const silent = await startFakeRpc(() => new Promise(() => {}));
  cleanups.push(silent.stop);
  const check = await contractCheck();
  const start = Date.now();
  const chain = connect([silent.url, node.rpcUrl], { timeoutMs: 200 });
  expect((await chain.verifyMessage(check)).result).toBe('valid');
  expect(Date.now() - start).toBeLessThan(2000);
});

it('accepts a normal wallet without asking the chain', async () => {
  const signer = node.wallet(0);
  const chain = connect([]);
  const valid = { result: 'valid', kind: 'eoa', blockNumber: null };
  const { address } = signer;
  expect(
    await chain.verifyMessage({
      address,
      message,
      signature: await signer.signMessage({ message }),
    }),
  ).toEqual(valid);
  expect(
    await chain.verifyTypedData({
      address,
      typedData,
      signature: await signer.signTypedData(typedData),
    }),
  ).toEqual(valid);
});

it('accepts contract wallets, also before they are deployed', async () => {
  const owner = node.wallet(1);
  const chain = connect();
  const valid = { result: 'valid', kind: 'contract', blockNumber: expect.any(BigInt) };
  for (const wallet of [
    await node.contractWallet(owner),
    await node.undeployedContractWallet(owner),
  ]) {
    const { address } = wallet;
    const signature = await wallet.signMessage({ message });
    expect(await chain.verifyMessage({ address, message, signature })).toEqual(valid);
    expect(await chain.verifyMessage({ address, message: 'Other', signature })).toEqual({
      result: 'invalid',
    });
    expect(
      await chain.verifyTypedData({
        address,
        typedData,
        signature: await wallet.signTypedData(typedData),
      }),
    ).toEqual(valid);
  }
});

it('accepts an empty signature only after the wallet approved the message on chain', async () => {
  const wallet = await node.contractWallet(node.wallet(2));
  const chain = connect();
  const empty = { address: wallet.address, message, signature: '0x' } as const;
  expect(await chain.verifyMessage(empty)).toEqual({ result: 'invalid' });
  await wallet.approve(hashMessage(message));
  expect(await chain.verifyMessage(empty)).toMatchObject({ result: 'valid', kind: 'contract' });
  expect(await chain.verifyMessage({ ...empty, address: node.wallet(2).address })).toEqual({
    result: 'invalid',
  });
});

it('treats a wallet with EIP-7702 code as a normal wallet only when its own key signed', async () => {
  const [account, other] = [node.wallet(3), node.wallet(4)];
  const code = await node.contractWallet(other);
  await createTestClient({ mode: 'anvil', transport: http(node.rpcUrl) }).setCode({
    address: account.address,
    bytecode: concatHex(['0xef0100', code.address]),
  });
  const { address } = account;
  const own = await account.signMessage({ message });
  expect(await connect().verifyMessage({ address, message, signature: own })).toEqual({
    result: 'valid',
    kind: 'eoa',
    blockNumber: null,
  });
  // Accepted by the code it uses, which can change: the limits for contract wallets apply.
  const viaCode = await other.signMessage({ message });
  expect(await connect().verifyMessage({ address, message, signature: viaCode })).toMatchObject({
    result: 'valid',
    kind: 'contract',
  });
});

it('does not take an echo of the question for a yes', async () => {
  // The identity precompile returns its input, which starts with the EIP-1271 "valid" value.
  const address = '0x0000000000000000000000000000000000000004';
  expect(await connect().verifyMessage({ address, message, signature: '0x' })).toEqual({
    result: 'invalid',
  });
});

it('accepts an address in any letter case', async () => {
  const wallet = await node.contractWallet(node.wallet(1));
  const address: Hex = `0x${wallet.address.slice(2).toUpperCase()}`;
  const signature = await wallet.signMessage({ message });
  expect(await connect().verifyMessage({ address, message, signature })).toMatchObject({
    result: 'valid',
  });
});

it('leaves nothing on chain after an ERC-6492 check', async () => {
  const wallet = await node.contractWallet(node.wallet(7));
  const { address } = wallet;
  // The wrapper may name any call. Here it approves the message, which then counts inside the check.
  const signature = serializeErc6492Signature({
    address,
    data: encodeFunctionData({
      abi: parseAbi(['function approve(bytes32)']),
      args: [hashMessage(message)],
    }),
    signature: '0x',
  });
  await connect().verifyMessage({ address, message, signature });
  expect(await connect().verifyMessage({ address, message, signature: '0x' })).toEqual({
    result: 'invalid',
  });
});

it('refuses wrong, malformed and oversized signatures', async () => {
  const chain = connect();
  const { address } = node.wallet(0);
  const wallet = await node.contractWallet(node.wallet(1));
  const wrong = await node.wallet(5).signMessage({ message });
  const big = (bytes: number): Hex => `0x${'11'.repeat(bytes)}`;
  for (const [who, signature] of [
    [address, wrong],
    [wallet.address, wrong],
    [node.factory, wrong], // a contract without isValidSignature
    [address, '0x1234'],
    [address, 'nonsense'],
    [address, big(16 * 1024)],
    [zeroAddress, big(65)],
    ['0x12', wrong],
  ] as [Hex, Hex][])
    expect(await chain.verifyMessage({ address: who, message, signature })).toEqual({
      result: 'invalid',
    });
  // Too large is refused before any RPC is asked.
  expect(
    await connect([]).verifyMessage({ address, message, signature: big(16 * 1024 + 1) }),
  ).toEqual({ result: 'invalid' });
});

it('says unknown, never invalid, when the chain could not be asked', async () => {
  const wallet = await node.contractWallet(node.wallet(1));
  const ask = async (urls: string[], text = message) =>
    connect(urls).verifyMessage({
      address: wallet.address,
      message: text,
      signature: await wallet.signMessage({ message }),
    });
  const unknown = { result: 'unknown', reason: expect.any(String) };
  expect(await ask([NOWHERE])).toEqual(unknown);
  expect(await ask([await limited()])).toEqual(unknown); // healthy, but the check itself failed
  expect(await ask([NOWHERE, await limited(), node.rpcUrl])).toMatchObject({ result: 'valid' });
  expect(await ask([NOWHERE, node.rpcUrl], 'Other')).toEqual({ result: 'invalid' });
});

it('asks the next RPC before it says invalid', async () => {
  const wallet = await node.contractWallet(node.wallet(1));
  const refuses = await altered((method, real) =>
    method === 'eth_call' ? { result: '0x00' } : real,
  );
  const check = {
    address: wallet.address,
    message,
    signature: await wallet.signMessage({ message }),
  };
  expect(await connect([refuses, node.rpcUrl]).verifyMessage(check)).toMatchObject({
    result: 'valid',
  });
  expect(await connect([refuses]).verifyMessage(check)).toEqual({ result: 'invalid' });
});

it('never follows an address a contract names', async () => {
  let asked = 0;
  const gateway = await startFakeRpc(() => {
    asked++;
    return { result: '0x01' };
  });
  cleanups.push(gateway.stop);
  // OffchainLookup(address sender, string[] urls, bytes callData, bytes4 callback, bytes extraData)
  const address = (await node.contractWallet(node.wallet(1))).address;
  const data = encodeErrorResult({
    abi: parseAbi(['error OffchainLookup(address, string[], bytes, bytes4, bytes)']),
    args: [address, [gateway.url], '0x', '0x12345678', '0x'],
  });
  const rpc = await altered((method, real) =>
    method === 'eth_call' ? { error: { code: 3, message: 'execution reverted', data } } : real,
  );
  for (const signature of ['0x', `0x${'11'.repeat(65)}`] as const)
    expect(await connect([rpc]).verifyMessage({ address, message, signature })).toEqual({
      result: 'invalid',
    });
  expect(asked).toBe(0);
});

it('does not take a signature wrapped for another wallet', async () => {
  const mine = await node.undeployedContractWallet(node.wallet(5));
  const signature = await mine.signMessage({ message });
  const theirs = (await node.contractWallet(node.wallet(6))).address;
  expect(await connect().verifyMessage({ address: theirs, message, signature })).toEqual({
    result: 'invalid',
  });
  const junk = serializeErc6492Signature({ address: NO_CODE, data: '0x', signature: '0x11' });
  expect(await connect().verifyMessage({ address: theirs, message, signature: junk })).toEqual({
    result: 'invalid',
  });
});
