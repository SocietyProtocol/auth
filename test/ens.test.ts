import {
  type Hex,
  decodeFunctionData,
  encodeAbiParameters,
  encodeErrorResult,
  encodeFunctionResult,
  parseAbi,
  toFunctionSelector,
  zeroAddress,
} from 'viem';
import * as chains from 'viem/chains';
import { afterEach, expect, it, vi } from 'vitest';
import { createEns } from '../src/ens.ts';
import { mainnet } from '../src/ens.ts';
import { safeFetch } from '../src/safe-fetch.ts';
import { type Answer, startFakeRpc } from './fake-rpc.ts';

vi.mock('../src/safe-fetch.ts', async (original) => {
  const real = await original<typeof import('../src/safe-fetch.ts')>();
  return { ...real, safeFetch: vi.fn(real.safeFetch) };
});

const ABI = parseAbi([
  'function reverseWithGateways(bytes, uint256, string[]) view returns (string, address, address)',
  'function resolveWithGateways(bytes, bytes, string[]) view returns (bytes, address)',
  'error OffchainLookup(address, string[], bytes, bytes4, bytes)',
]);
const ADDRESS = '0x00000000000000000000000000000000000000aa';
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const clean of cleanups.splice(0)) await clean();
});

/** Answers like the ENS resolver contract. */
async function ens(name: string, avatar = ''): Promise<ReturnType<typeof createEns>> {
  const rpc = await startFakeRpc(({ params }): Answer => {
    const { data } = params[0] as { data: Hex };
    const { functionName } = decodeFunctionData({ abi: ABI, data });
    if (functionName === 'reverseWithGateways')
      return {
        result: encodeFunctionResult({
          abi: ABI,
          functionName,
          result: [name, zeroAddress, zeroAddress],
        }),
      };
    const text = encodeAbiParameters([{ type: 'string' }], [avatar]);
    return {
      result: encodeFunctionResult({ abi: ABI, functionName, result: [text, zeroAddress] }),
    };
  });
  cleanups.push(rpc.stop);
  return createEns(rpc.url);
}

it('asks the same contract as viem', () => {
  const { id, nativeCurrency, contracts } = mainnet;
  expect(chains.mainnet).toMatchObject({ id, nativeCurrency, contracts });
});

it('finds a name and an https avatar', async () => {
  const found = await ens('someone.eth', 'https://images.example.org/a.png');
  expect(await found.name(ADDRESS)).toBe('someone.eth');
  expect(await found.avatar(ADDRESS)).toBe('https://images.example.org/a.png');
});

it('gives null for nothing, odd names, other links and a failing RPC', async () => {
  const nothing = await ens('');
  expect(await nothing.name(ADDRESS)).toBeNull();
  expect(await nothing.avatar(ADDRESS)).toBeNull();
  expect(await (await ens('Some\u200bone.eth')).name(ADDRESS)).toBeNull();
  for (const link of ['http://images.example.org/a.png', 'ipfs://abc', 'data:image/png,x', 'junk'])
    expect(await (await ens('someone.eth', link)).avatar(ADDRESS)).toBeNull();
  expect(await createEns('http://127.0.0.1:1').name(ADDRESS)).toBeNull();
});

it('does not let a name send requests into our network', async () => {
  let asked = 0;
  const inside = await startFakeRpc(() => {
    asked++;
    return { result: '0x' };
  });
  let calls = 0;
  const rpc = await startFakeRpc(({ params }) => {
    calls++;
    const { to } = params[0] as { to: Hex };
    const urls = [inside.url, inside.url.replace('http:', 'https:'), `${inside.url}/{data}`];
    const data = encodeErrorResult({
      abi: ABI,
      errorName: 'OffchainLookup',
      args: [to, urls, '0x12', toFunctionSelector('done(bytes,bytes)'), '0x'],
    });
    return { error: { code: 3, message: 'execution reverted', data } };
  });
  cleanups.push(inside.stop, rpc.stop);
  expect(await createEns(rpc.url).name(ADDRESS)).toBeNull();
  expect(calls).toBe(1);
  expect(asked).toBe(0);
});

it('asks the gateway a name uses, through safeFetch', async () => {
  vi.mocked(safeFetch).mockResolvedValueOnce({
    body: Buffer.from('{"data":"0xabcd"}'),
    type: 'application/json',
  });
  const done = toFunctionSelector('done(bytes,bytes)');
  const rpc = await startFakeRpc(({ params }) => {
    const { to, data } = params[0] as { to: Hex; data: Hex };
    if (data.startsWith(done))
      return {
        result: encodeFunctionResult({
          abi: ABI,
          functionName: 'reverseWithGateways',
          result: [data.includes('abcd') ? 'offchain.eth' : '', zeroAddress, zeroAddress],
        }),
      };
    const lookup = encodeErrorResult({
      abi: ABI,
      errorName: 'OffchainLookup',
      args: [to, ['https://gateway.example.org/{sender}/{data}'], '0x12', done, '0x'],
    });
    return { error: { code: 3, message: 'execution reverted', data: lookup } };
  });
  cleanups.push(rpc.stop);
  expect(await createEns(rpc.url).name(ADDRESS)).toBe('offchain.eth');
  expect(vi.mocked(safeFetch).mock.lastCall![0]).toMatch(
    /^https:\/\/gateway\.example\.org\/0x[0-9a-f]{40}\/0x12$/,
  );
});

it('asks no more gateways once the time is up', async () => {
  const deadline = new AbortController();
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
  let asked = 0;
  vi.mocked(safeFetch).mockImplementation(async () => {
    if (++asked === 3) deadline.abort();
    throw new Error('Gateway is down');
  });
  const rpc = await startFakeRpc(({ params }) => {
    const { to } = params[0] as { to: Hex };
    const urls = Array.from({ length: 200 }, (_, i) => `https://gateway.example.org/${i}/{data}`);
    const data = encodeErrorResult({
      abi: ABI,
      errorName: 'OffchainLookup',
      args: [to, urls, '0x12', toFunctionSelector('done(bytes,bytes)'), '0x'],
    });
    return { error: { code: 3, message: 'execution reverted', data } };
  });
  cleanups.push(rpc.stop, async () => {
    timeout.mockRestore();
    vi.mocked(safeFetch).mockReset();
  });
  expect(await createEns(rpc.url).name(ADDRESS)).toBeNull();
  expect(asked).toBe(3);
});
