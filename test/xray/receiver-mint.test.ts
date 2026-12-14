// A token that mints to the receiver inside its own move hides part of its fee: the receiver's loss is the fee less
// the mint, a lower bound on the fee. measure() cleared the reading (tax not identifiable) without keeping that lower
// bound, so a fee at or above maxTaxBps read as NOT_MEASURED and the verdict went from CONDEMN to WARN. Without a
// reading there is no downgrade: the loss still feeds taxFloorBps, as the sale readings already did.
// The oracle is the fake token's own rule (fake.ts receiverMint): loss = feeBps - mintBps, never the code under test.
// Red on 0cc066e (the CONDEMN cases are WARN there and no floor is kept); the controls are green there.
// Mutant M1, measure.ts continuity: drop the floor before the reading is cleared -> the first test goes red.
import test from 'node:test';
import assert from 'node:assert/strict';
import { runXray } from '../../src/xray/index.js';
import { fakeNode, TOKEN, type FakeOpts } from './fake.js';

const IN = { chainId: 8453, token: TOKEN, amountIn: 10n ** 15n + 7n, maxTaxBps: 500, salt: '0x' + '03'.padStart(64, '0') };
const down = { error: { code: -32601, message: 'the method eth_simulateV1 does not exist/is not available' } };
const refused = { error: { code: -32602, message: 'state override refused' } };
const RUNGS: [string, Record<string, unknown>][] = [['A:d4', {}], ['C', { 'A:d4': down, 'A:d2': down, B: refused }]];
const READ = { buy: 'buyTaxBps', transfer: 'transferTaxBps' } as const;
const run = async (o: FakeOpts, probe: Record<string, unknown>) => {
  const r: any = await runXray(fakeNode({ ...o, probe }).transport, IN);
  return { r, m: r.instruments.find((x: any) => x.name === 'sim')?.values ?? {} };
};

test('[receiver mint] a fee at or above maxTaxBps, partly hidden by a mint to the receiver, still condemns', async () => {
  for (const [rung, probe] of RUNGS) {
    for (const on of ['buy', 'transfer'] as const) {
      // 10 % fee, 1 % minted back: the loss is 900 bps >= 500.
      const { r, m } = await run({ receiverMint: { on, feeBps: 1000n, mintBps: 100n } }, probe);
      assert.equal(r.rung, rung);
      assert.equal(r.verdict, 'CONDEMN', `${rung} ${on}: ${r.text}`);
      assert.equal(m.taxFloorBps, 900n, `${rung} ${on} floor`);
      assert.equal(m[READ[on]], null, `${rung} ${on}: the reading itself stays not identifiable`);
      // Below the cap the lower bound is kept too (3 % fee, 1 % minted back: 200 bps; the buy reading rounds up over
      // the Router's fee, so at most 1 bps more).
      const lo = await run({ receiverMint: { on, feeBps: 300n, mintBps: 100n } }, probe);
      assert.ok(lo.m.taxFloorBps === 200n || lo.m.taxFloorBps === 201n, `${rung} ${on} floor below the cap: ${lo.m.taxFloorBps}`);
    }
  }
});

test('[receiver mint] controls: a loss below maxTaxBps, or none, stays NOT_MEASURED (WARN), never MEASURED', async () => {
  for (const [rung, probe] of RUNGS) {
    for (const on of ['buy', 'transfer'] as const) {
      for (const [feeBps, mintBps] of [[499n, 100n], [400n, 100n], [100n, 100n]] as const) {
        const { r } = await run({ receiverMint: { on, feeBps, mintBps } }, probe);
        assert.equal(r.rung, rung);
        assert.equal(r.verdict, 'WARN', `${rung} ${on} ${feeBps}/${mintBps}: ${r.text}`);
      }
    }
  }
});
