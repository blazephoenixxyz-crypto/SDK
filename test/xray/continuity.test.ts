// The actor's balance and the token's supply move only inside the probe's own moves (buy, sale, transfers, later
// sale). A token that moves either between them (a fee taken on approve, a mint to the pair that hides a fee) must
// not read as MEASURED: a fall of the actor's balance is at least that much tax (a lower bound, it condemns at
// maxTaxBps), any other unexplained move is NOT_MEASURED. The oracle is the fake token's own rule (fake.ts
// onApprove, mintToPairBps), never the code under test.
// Red on eb3c5e4 (every case below except the controls is MEASURED there).
// Mutants, each turns a case red:
//   K1 tiers.ts toResult: the actor's gaps are not walked (no gap reported);
//   K2 measure.ts: a fall of the actor's balance is not a tax floor;
//   K3 measure.ts: a rise of the actor's balance is not flagged;
//   K4 tiers.ts toResult: the supply's gaps are not walked;
//   K5 tiers.ts toResult: the supply minted inside a move is not reported;
//   K6 measure.ts instrumentVerdict: the unexplained flag does not bar MEASURED;
//   K7 tiers.ts CONT.x: the gap rem -> lateA:x (the later approval) is taken for a move.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runXray } from '../../src/xray/index.js';
import { fakeNode, TOKEN, type FakeOpts } from './fake.js';

const IN = { chainId: 8453, token: TOKEN, amountIn: 10n ** 15n + 7n, maxTaxBps: 500, salt: '0x' + '02'.padStart(64, '0') };
const down = { error: { code: -32601, message: 'the method eth_simulateV1 does not exist/is not available' } };
const refused = { error: { code: -32602, message: 'state override refused' } };
const RUNGS: [string, Record<string, unknown>][] = [['A:d4', {}], ['C', { 'A:d4': down, 'A:d2': down, B: refused }]];
const run = async (o: FakeOpts, probe: Record<string, unknown>) => {
  const r: any = await runXray(fakeNode({ ...o, probe }).transport, IN);
  return { r, m: r.instruments.find((x: any) => x.name === 'sim')?.values ?? {} };
};

test('[continuity] controls: an honest token, untaxed or taxed inside its moves, stays MEASURED at A and C', async () => {
  for (const [rung, probe] of RUNGS) {
    for (const taxBps of [0n, 300n]) {
      const { r } = await run({ taxBps }, probe);
      assert.equal(r.rung, rung); assert.equal(r.verdict, 'MEASURED', `${rung} ${taxBps} ${r.text}`);
    }
  }
});

test('[continuity 6384] a fee on approve (the approver loses a share of its balance) is a tax floor: both sides of maxTaxBps', async () => {
  for (const [rung, probe] of RUNGS) {
    // Paid to another wallet (supply unchanged) and burned (supply falls outside a move).
    for (const burn of [false, true]) {
      // Taken on the first approval only (the sale's), so the later sale, sized from a balance read after it, still runs.
      // floor(b * bps / 1e4) of a large balance b reads back as exactly bps.
      const fee = (bps: bigint) => (b: bigint, n: number) => { if (n > 0) return {}; const f = (b * bps) / 10_000n; return { actor: -f, other: burn ? 0n : f }; };
      const lo = await run({ onApprove: fee(499n) }, probe);
      assert.equal(lo.r.rung, rung);
      assert.equal(lo.r.verdict, 'WARN', `${rung} burn=${burn} 499: ${lo.r.text}`);
      assert.equal(lo.m.taxFloorBps, 499n, `${rung} burn=${burn} 499 floor`);
      const hi = await run({ onApprove: fee(500n) }, probe);
      assert.equal(hi.r.verdict, 'CONDEMN', `${rung} burn=${burn} 500: ${hi.r.text}`);
      assert.equal(hi.m.taxFloorBps, 500n, `${rung} burn=${burn} 500 floor`);
      const big = await run({ onApprove: fee(5000n) }, probe);
      assert.equal(big.r.verdict, 'CONDEMN', `${rung} burn=${burn} 5000`);
    }
  }
});

test('[continuity] a rise of the approver balance outside a move (paid in by another wallet) is NOT_MEASURED', async () => {
  for (const [rung, probe] of RUNGS) {
    const { r } = await run({ onApprove: (b, n) => (n > 0 ? {} : { actor: b / 100n, other: -(b / 100n) }) }, probe);
    assert.equal(r.rung, rung); assert.equal(r.verdict, 'WARN', `${rung} ${r.text}`);
  }
});

test('[continuity] the same rise on the second approval (before the later sale) is NOT_MEASURED at A', async () => {
  const { r } = await run({ onApprove: (b, n) => (n === 1 ? { actor: b / 100n, other: -(b / 100n) } : {}) }, {});
  assert.equal(r.rung, 'A:d4'); assert.equal(r.verdict, 'WARN', r.text);
});

test('[continuity 6220] supply minted outside a move (on approve, to another wallet) is NOT_MEASURED', async () => {
  for (const [rung, probe] of RUNGS) {
    const { r } = await run({ onApprove: (_b, n) => (n > 0 ? {} : { other: 10n ** 24n }) }, probe);
    assert.equal(r.rung, rung); assert.equal(r.verdict, 'WARN', `${rung} ${r.text}`);
  }
});

test('[continuity 6220] a fee on moves to the pair hidden by minting the same amount to the pair is NOT_MEASURED', async () => {
  for (const [rung, probe] of RUNGS) {
    for (const bps of [1n, 5000n]) {
      const { r, m } = await run({ mintToPairBps: bps }, probe);
      assert.equal(r.rung, rung); assert.equal(r.verdict, 'WARN', `${rung} ${bps} ${r.text}`);
      assert.equal(m.sellTaxSwapBps, null, `${rung} ${bps} the sale reading`);
    }
  }
});
