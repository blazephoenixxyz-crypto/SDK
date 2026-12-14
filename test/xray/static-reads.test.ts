// Tier A reads every balance and the supply through a forwarder by STATICCALL, never as a transaction of the actor.
// A read sent as the actor's own transaction is a call the token can write in (balanceOf need not be view), and no
// wallet ever sends one: a token that marks an account on such a read and exempts it later is MEASURED by a probe
// that reads that way and taxes every user. The oracle is the fake token's own rule (fake.ts gate, h.reads), never
// the code under test; the fake runs a call to an address with overridden code as a static call (fake.ts).
// Red on 86ff1ba (the vector is MEASURED there; the forwarder does not exist).
// Mutants, each turns a case red:
//   S1 tiers.ts prepareA: reads go to the token as the actor's transaction (no forwarder);
//   S2 tiers.ts READ_FORWARDER: CALL (0xf1) in place of STATICCALL (0xfa);
//   S3 index.ts: the forwarder address does not depend on the salt;
//   S4 tiers.ts readerCode: no per-run tail (one code hash for every run).
//   S5 tiers.ts prepareA: no code override for the forwarder;
//   S8 scan.ts report: the tier's limits are not attached to the report (limits: []).
// The forwarder's bytes are executed in test/xray/forwarder-exec.test.ts (mutants S2, S4, S6, S7).
import test from 'node:test';
import assert from 'node:assert/strict';
import { keccak256 } from 'viem';
import { runXray } from '../../src/xray/index.js';
import * as tiers from '../../src/xray/tiers.js';
import { fakeNode, TOKEN, type GateCall } from './fake.js';

const IN = { chainId: 8453, token: TOKEN, amountIn: 10n ** 15n + 7n, maxTaxBps: 500 };
const down = { error: { code: -32601, message: 'the method eth_simulateV1 does not exist/is not available' } };
const refused = { error: { code: -32602, message: 'state override refused' } };
const lc = (a: unknown) => String(a).toLowerCase();
/** Tax 50 % unless the sender has read its TOKEN balance by a transaction earlier in the same simulation. */
const markOnRead = (c: GateCall) => c.h.reads.length === 0;
const sims = (reqs: any[]) => reqs.filter((q: any) => q.method === 'eth_simulateV1' && q.params[0].blockStateCalls.flatMap((b: any) => b.calls).length > 1);

test('[static-reads M6] a token exempting an account that read its balance by transaction is CONDEMN at tier A', async () => {
  const r: any = await runXray(fakeNode({ taxBps: 5000n, gate: markOnRead }).transport, IN);
  assert.equal(r.rung, 'A:d4');
  assert.equal(r.verdict, 'CONDEMN', r.text);
});

test('[static-reads M6] control: an honest token, untaxed or taxed 300 bps, stays MEASURED through the forwarder', async () => {
  for (const taxBps of [0n, 300n]) {
    const r: any = await runXray(fakeNode({ taxBps }).transport, IN);
    assert.equal(r.rung, 'A:d4');
    assert.equal(r.verdict, 'MEASURED', `${taxBps}: ${r.text}`);
  }
});

test('[static-reads M6] tier A requests: every read goes to the forwarder, no read is a call to its target; moves and quotes stay direct', async () => {
  const n = fakeNode({ taxBps: 0n });
  await runXray(n.transport, IN);
  const runs = sims(n.reqs);
  assert.ok(runs.length > 0);
  let most = 0;
  for (const q of runs) {
    const bsc = q.params[0].blockStateCalls;
    const ov = bsc[0].stateOverrides;
    const F = Object.keys(ov).find((a) => typeof ov[a].code === 'string');
    assert.ok(F, 'the forwarder code is injected in the first block');
    assert.ok(String(ov[F!].code).startsWith(tiers.READ_FORWARDER ?? '\u0000'), 'injected code = the forwarder runtime + tail');
    const calls = bsc.flatMap((b: any) => b.calls);
    const sel = (c: any) => String(c.data).slice(0, 10);
    // balanceOf(address) 0x70a08231, totalSupply() 0x18160ddd: never sent straight to a contract by the actor.
    assert.equal(calls.filter((c: any) => ['0x70a08231', '0x18160ddd'].includes(sel(c))).length, 0, 'no direct read');
    const viaF = calls.filter((c: any) => lc(c.to) === lc(F));
    most = Math.max(most, viaF.length);
    for (const c of viaF) {
      const inner = '0x' + String(c.data).slice(42);
      assert.ok(['0x70a08231', '0x18160ddd'].includes(inner.slice(0, 10)), `forwarded: ${inner.slice(0, 10)}`);
      assert.match(String(c.data), /^0x[0-9a-f]{40}/i);
    }
    // Quotes are view calls of the pinned Quoter and stay direct (a static frame would break a transient lock).
    assert.ok(calls.some((c: any) => sel(c) !== '0x' && lc(c.to) !== lc(F) && !['0x70a08231', '0x18160ddd'].includes(sel(c))));
  }
  assert.ok(most >= 8, `reads through the forwarder in the fullest round: ${most}`);
});

test('[static-reads M6] the forwarder: STATICCALL is its only call, it writes nothing, and the tail after RETURN is data', () => {
  const code: string = tiers.READ_FORWARDER ?? '0x';
  assert.match(code, /^0x([0-9a-f]{2})+$/);
  const ops: number[] = [];
  const b = Buffer.from(code.slice(2), 'hex');
  for (let i = 0; i < b.length; i++) { ops.push(b[i]); if (b[i] >= 0x60 && b[i] <= 0x7f) i += b[i] - 0x5f; }
  assert.ok(ops.includes(0xfa), 'STATICCALL present');
  // CREATE, CALL, CALLCODE, DELEGATECALL, CREATE2, SELFDESTRUCT, SSTORE, TSTORE, LOG0-4.
  for (const bad of [0xf0, 0xf1, 0xf2, 0xf4, 0xf5, 0xff, 0x55, 0x5d, 0xa0, 0xa1, 0xa2, 0xa3, 0xa4]) assert.ok(!ops.includes(bad), `opcode 0x${bad.toString(16)}`);
  assert.equal(ops.at(-1), 0xf3, 'the runtime ends in RETURN, so a tail appended after it never runs');
  const F = '0x' + '5a'.repeat(20);
  assert.equal(tiers.readerCode?.(F), code + F.slice(2).toLowerCase());
});

test('[static-reads M6] the forwarder is drawn per run: two runs of one public input use different addresses and code hashes', async () => {
  const one = async () => {
    const n = fakeNode({ taxBps: 0n });
    await runXray(n.transport, IN);
    const ov = sims(n.reqs)[0].params[0].blockStateCalls[0].stateOverrides;
    const F = Object.keys(ov).find((a) => typeof ov[a].code === 'string')!;
    return { F: lc(F), h: keccak256(ov[F].code) };
  };
  const a = await one(), b = await one();
  assert.notEqual(a.F, b.F);
  assert.notEqual(a.h, b.h);
});

test('[static-reads M6] tier C reads by CALL from Multicall3 (no override there): the limit is declared, not hidden', async () => {
  const r: any = await runXray(fakeNode({ taxBps: 5000n, gate: markOnRead, probe: { 'A:d4': down, 'A:d2': down, B: refused } }).transport, IN);
  assert.equal(r.rung, 'C');
  // Tier C cannot see this vector (the token marks the reader and exempts it): the verdict is MEASURED, and the limit
  // that says so travels with it, in the report's fields and in its text.
  assert.equal(r.verdict, 'MEASURED', r.text);
  assert.deepEqual(r.limits, tiers.TIER_LIMITS.C);
  const byCall = tiers.TIER_LIMITS.C.filter((l: string) => /reads? .*by CALL/i.test(l));
  assert.equal(byCall.length, 1, 'TIER_LIMITS.C names the read by CALL once');
  assert.ok(r.limits.includes(byCall[0]), 'the report carries the read by CALL limit');
  assert.ok(String(r.text).includes(byCall[0]), 'the text carries the read by CALL limit');
  assert.ok(!tiers.TIER_LIMITS.A.some((l: string) => /reads? .*by CALL/i.test(l)));
});
