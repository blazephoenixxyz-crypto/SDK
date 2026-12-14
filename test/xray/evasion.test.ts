// A token that tells the probe from a user by something the probe chose (its actors, its gas, its approval, its
// price) must not read as MEASURED. Each case is a token that taxes 50 % unless it sees the probe's fingerprint;
// the oracle is the fake token's own rule (fake.ts gate), never the code under test.
// Red on 6e9ee83 (each case MEASURED there). Mutants, each turns its case red again:
//   M1  index.ts withSalt(): a constant salt instead of a random one;
//   M2a scan.ts runTier: skip the confirmation round;
//   M2b tiers.ts confirmGas: return `first` (the fixed gas);
//   M2c tiers.ts planSteps: alt keeps the exact approval amount;
//   M2d tiers.ts planSteps: alt keeps the approval in the sale's block;
//   M3  ctx.ts feeFor: gasPrice = max(eth_gasPrice, maxFee).
import test from 'node:test';
import assert from 'node:assert/strict';
import { keccak256, toHex, getAddress } from 'viem';
import { runXray } from '../../src/xray/index.js';
import { inputHash } from '../../src/xray/step.js';
import { fakeNode, TOKEN, LATEST, header, type GateCall } from './fake.js';

const IN = { chainId: 8453, token: TOKEN, amountIn: 10n ** 15n, maxTaxBps: 500 };
const TAX = 5000n;
const down = { error: { code: -32601, message: 'the method eth_simulateV1 does not exist/is not available' } };
const refused = { error: { code: -32602, message: 'state override refused' } };
const isSale = (c: GateCall) => c.fn === 'swapExactIn' && String(c.args[0].hops[0].tokenIn).toLowerCase() === TOKEN.toLowerCase();
const run = (gate: (c: GateCall) => boolean, probe: Record<string, unknown> = {}, input: any = IN) => runXray(fakeNode({ probe, taxBps: TAX, gate }).transport, input);

test('[evasion] control: the same 50 % token without a fingerprint gate is CONDEMN at A:d4 and C', async () => {
  for (const probe of [{}, { 'A:d4': down, 'A:d2': down, B: refused }]) assert.equal((await run(() => true, probe)).verdict, 'CONDEMN');
});

test('[evasion M1] actors derivable from the public input: a token exempting them is no longer MEASURED', async () => {
  const old = (who: string) => getAddress('0x' + keccak256(toHex(`blazephoenix-xray:${who}:${inputHash(IN)}`)).slice(-40)).toLowerCase();
  const exempt = new Set([old('X'), old('Y')]);
  const r = await run((c) => !exempt.has(c.from.toLowerCase()));
  assert.equal(r.verdict, 'CONDEMN', r.text);
  // The property, not one formula: two runs of the same public input use different actors.
  const senders = async () => { const n = fakeNode({ taxBps: 0n }); await runXray(n.transport, IN);
    return n.reqs.filter((q: any) => q.method === 'eth_simulateV1').map((q: any) => q.params[0].blockStateCalls[0].calls[0].from.toLowerCase())[0]; };
  assert.notEqual(await senders(), await senders());
});

const NOT_CLEAN = async (gate: (c: GateCall) => boolean) => {
  const r = await run(gate);
  assert.notEqual(r.verdict, 'MEASURED', r.text);
  assert.match(r.text, /confirmation round differs/);
};

test('[evasion M2] call gas: a token taxing only below 2,500,000 gas left is not MEASURED', async () => {
  await NOT_CLEAN((c) => isSale(c) && c.gas !== null && c.gas < 2_500_000n);
});
test('[evasion M2] approval of exactly the sale amount: a token exempting it is not MEASURED', async () => {
  await NOT_CLEAN((c) => isSale(c) && c.h.approves.at(-1)?.amount !== c.args[1]);
});
test('[evasion M2] approval in an earlier block than the sale: a token taxing only then is not MEASURED', async () => {
  await NOT_CLEAN((c) => isSale(c) && c.h.approves.length > 0 && c.h.approves.at(-1)!.blk < c.blk);
});
test('[evasion M2] a large or above-balance approval: a token taxing only after one is not MEASURED', async () => {
  await NOT_CLEAN((c) => isSale(c) && c.h.approves.some((a) => a.amount > 10n ** 30n));
});

const BF = BigInt(header(LATEST - 9).baseFeePerGas); // max(bf_B, bf_B+1) in the fake
test('[evasion M3] tier C legacy price: a token exempting tx.gasprice > 1.5 x base fee is CONDEMN', async () => {
  const r = await run((c) => c.gasPrice !== null && 2n * c.gasPrice <= 3n * BF, { 'A:d4': down, 'A:d2': down, B: refused });
  assert.equal(r.rung, 'C');
  assert.equal(r.verdict, 'CONDEMN', r.text);
});
test('[evasion M3] tier A (EIP-1559 fields): tx.gasprice = base fee + tip already; the same gate was CONDEMN before the fix too', async () => {
  const r = await run((c) => c.gasPrice !== null && 2n * c.gasPrice <= 3n * BF);
  assert.equal(r.rung, 'A:d4');
  assert.equal(r.verdict, 'CONDEMN', r.text);
});

test('[evasion] an honest token is unchanged: tax 0 and 300 bps stay MEASURED through the confirmation round', async () => {
  for (const taxBps of [0n, 300n]) assert.equal((await runXray(fakeNode({ taxBps }).transport, IN)).verdict, 'MEASURED');
});

// N, X, Y and salt are validated before use (bad_input), never coerced. Red on 6e9ee83 for N, X, Y (salt is new).
// Mutant: drop the N/X/Y/salt checks in xrayProgram.
test('[input] N, X, Y and salt: malformed values are bad_input', async () => {
  const { xrayStart, XrayError } = await import('../../src/xray/index.js');
  const bad = [{ N: 0 }, { N: -1 }, { N: 1.5 }, { N: '5' }, { X: '0x12' }, { Y: 7 }, { X: 'not an address' }, { salt: '0x12' }, { salt: 5 }];
  for (const b of bad) assert.throws(() => xrayStart({ ...IN, ...b } as any), (e: unknown) => e instanceof XrayError && e.code === 'bad_input', JSON.stringify(b));
  for (const ok of [{ N: 1 }, { X: '0x' + '11'.repeat(20) }, { salt: '0x' + 'ab'.repeat(32) }]) assert.ok('need' in xrayStart({ ...IN, ...ok }));
});
