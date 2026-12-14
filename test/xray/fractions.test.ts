// The probe's sale and transfer fractions are drawn per run from its salt, and every amount it chooses is floored to
// GRID base units, where a whole-bps tax reads back exactly. Red on 30be97e: the fraction-gated token below is MEASURED
// there (the fractions were the public 50 / 10 / 10 %), and GRID / fractions() do not exist.
// Mutants, each turns a case red:
//   F1 ctx.ts fractions(): a constant draw (h = 0n);
//   F2 tiers.ts onGrid(): return v (no grid);
//   F2a tiers.ts advance: the sale amount is not floored to the grid;
//   F2b tiers.ts advance: the transfer amounts are not floored to the grid;
//   G1 tiers.ts: GRID = 9_999n (a grid on which a whole-bps tax does not read back exactly);
//   F3 index.ts: makeCtx without `fr` (the fixed defaults).
import test from 'node:test';
import assert from 'node:assert/strict';
import { runXray } from '../../src/xray/index.js';
import { fractions, FRACTION_RANGES } from '../../src/xray/ctx.js';
import { GRID } from '../../src/xray/tiers.js';
import { lossBps } from '../../src/xray/measure.js';
import { fakeNode, TOKEN, type GateCall } from './fake.js';

const IN = { chainId: 8453, token: TOKEN, amountIn: 10n ** 15n, maxTaxBps: 500 };
const salt = (i: number) => '0x' + i.toString(16).padStart(64, '0');
const values = ([lo, hi]: readonly [bigint, bigint]) => { const o: bigint[] = []; for (let v = lo; v <= hi; v += 100n) o.push(v); return o; };

test('[fractions] the grid is exact: every whole-bps tax, rounded down or up, reads back as itself on every grid amount', () => {
  // Exhaustive over t in [0, 10000] and both roundings, on grid amounts small and large (k * GRID).
  const ks = [1n, 2n, 3n, 7n, 9n, 10n, 11n, 99n, 101n, 12_345n, 10n ** 13n + 1n, 94_743_972_000_001n];
  for (const k of ks) {
    const s = k * GRID;
    for (let t = 0n; t <= 10_000n; t++) {
      const down = (s * t) / 10_000n, up = (s * t + 9_999n) / 10_000n;
      assert.equal(down, up, `grid amount ${s} t ${t}: the tax is a whole number`);
      assert.equal(lossBps(s - down, s), t, `grid amount ${s} t ${t}`);
    }
  }
  // Off the grid a tax rounded up reads 1 bps high: the reason for the grid.
  assert.equal(lossBps(10_001n - (10_001n * 499n + 9_999n) / 10_000n, 10_001n), 500n);
});

test('[fractions] fractions(salt) is a pure draw inside the finite set, and the set is reached', () => {
  const seen: Record<string, Set<bigint>> = { sellFracBps: new Set(), transferFracBps: new Set(), poolFracBps: new Set() };
  for (let i = 0; i < 4000; i++) {
    const f = fractions(salt(i));
    assert.deepEqual(fractions(salt(i)), f);
    for (const k of Object.keys(seen) as (keyof typeof FRACTION_RANGES)[]) {
      assert.ok(values(FRACTION_RANGES[k]).includes(f[k]), `${k} ${f[k]}`);
      seen[k].add(f[k]);
    }
  }
  for (const k of Object.keys(seen) as (keyof typeof FRACTION_RANGES)[]) assert.equal(seen[k].size, values(FRACTION_RANGES[k]).length, k);
});

// Salts that together reach every point of the three fraction ranges (found by the same pure draw).
function covering(): string[] {
  const need = { sellFracBps: new Set(values(FRACTION_RANGES.sellFracBps)), transferFracBps: new Set(values(FRACTION_RANGES.transferFracBps)), poolFracBps: new Set(values(FRACTION_RANGES.poolFracBps)) };
  const out: string[] = [];
  for (let i = 0; need.sellFracBps.size + need.transferFracBps.size + need.poolFracBps.size > 0; i++) {
    if (i > 100_000) throw new Error('the draw does not reach the whole fraction set');
    const f = fractions(salt(i));
    if (need.sellFracBps.has(f.sellFracBps) || need.transferFracBps.has(f.transferFracBps) || need.poolFracBps.has(f.poolFracBps)) {
      out.push(salt(i)); need.sellFracBps.delete(f.sellFracBps); need.transferFracBps.delete(f.transferFracBps); need.poolFracBps.delete(f.poolFracBps);
    }
  }
  return out;
}

test('[fractions] on every point of the fraction set, a token rounding its tax up reads exactly t at the token and through the router', async () => {
  const salts = covering();
  // A buy size that is not a round number, so the balances the fractions apply to are not round either.
  const amountIn = 10n ** 15n + 7n;
  for (const [t, v] of [[499n, 'MEASURED'], [500n, 'CONDEMN']] as const) {
    for (const s of salts) {
      const r: any = await runXray(fakeNode({ taxBps: t, taxRound: 'ceil' }).transport, { ...IN, amountIn, salt: s });
      const m = r.instruments.find((x: any) => x.name === 'sim').values;
      assert.equal(m.sellTaxBps, t, `${s} transfer to the pair`);
      assert.equal(m.transferTaxBps, t, `${s} wallet transfer`);
      assert.equal(m.sellTaxSwapBps, t, `${s} sale through the router`);
      if (v === 'CONDEMN') assert.equal(r.verdict, 'CONDEMN', s);
    }
  }
});

test('[fractions] a buy that delivers less than one grid step is WARN, with no sale run', async () => {
  const r: any = await runXray(fakeNode({ taxBps: 0n }).transport, { ...IN, amountIn: 1n, salt: salt(1) });
  assert.equal(r.verdict, 'WARN', r.text);
  assert.equal(r.instruments.find((x: any) => x.name === 'sim').values.sellOk, null, 'no sale ran');
});

// The vector of the report: a token that exempts a move of exactly 1/2, 1/10, 1/9 or all of the sender's balance.
// Within 0.1 % of the fraction, so flooring the amounts to the grid alone does not escape it.
const near = (a: bigint, b: bigint, n: bigint, d: bigint) => { const x = a * d - b * n, e = (b * d) / 1000n; return x >= -e && x <= e; };
const fractionGate = (c: GateCall) => {
  const amt = c.fn === 'swapExactIn' ? (String(c.args[0].hops[0].tokenIn).toLowerCase() === TOKEN.toLowerCase() ? c.args[1] : null) : c.fn === 'transfer' ? c.args[1] : null;
  if (amt === null) return false; // the buy is untaxed
  return !([[1n, 2n], [1n, 10n], [1n, 9n], [1n, 1n]] as const).some(([n, d]) => near(amt, c.bal, n, d));
};
test('[evasion fractions] a token exempting the public fractions of the balance is CONDEMN', async () => {
  for (let i = 1; i <= 4; i++) {
    const r = await runXray(fakeNode({ taxBps: 5000n, gate: fractionGate }).transport, { ...IN, salt: salt(i) });
    assert.equal(r.verdict, 'CONDEMN', r.text);
  }
  // Control: the same gate sees its fractions when they are the fixed ones, so the gate itself works.
  assert.equal(fractionGate({ fn: 'transfer', args: ['0x', 100n], bal: 1000n } as any), false);
});
