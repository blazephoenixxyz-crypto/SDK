// The on-chain index end to end: updateIndex, buildIndex, searchIndex and indexStatus over a chain in
// memory (test/find/fake-rpc.ts). The pieces below it (kinds, rpc, scan, store, symbols) are tested
// directly in onchain-scan.test.ts; here the subject is src/find/onchain/index.ts: the tip check and
// rollback, the grouped walks up, the walks down to the floor, small vs large and the recent window,
// Multicall3, the Hub's reads, the symbol lots, the coverage and the per-store lock.
// Oracles are the logs and answers put in the fake, never materialize's own output: an expected
// window floor is computed here from the fake's block time, an expected count from the fake's logs.
// Fresh MemoryStore per test, explicit hub, no network. Each test names the mutant that turns it red.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decodeFunctionData, getAddress, parseAbi, type Address, type Hex } from 'viem';
import { buildIndex, indexStatus, searchIndex, updateIndex, type Discovery, type IndexOptions } from '../../src/find/onchain/index.js';
import { HUB_KIND } from '../../src/find/onchain/scan.js';
import { FileStore, materialize, MemoryStore, type CursorOp, type IndexOp, type IndexStore } from '../../src/find/onchain/store.js';
import { MULTICALL3 } from '../../src/find/onchain/symbols.js';
import { addr, FakeChain, factoryLog, v2Log, v3Log, word, type FakeChainOptions, type FakeLog } from './fake-rpc.js';

const CHAIN = 8453;
const HUB = addr(0x11), F2 = addr(0xf2), F3 = addr(0xf3), F4 = addr(0xf4), F5 = addr(0xf5);
const ZERO = addr(0);
const tk = (n: number) => addr(0xa00 + n);
const pair = (n: number) => addr(0x100000 + n);
const lc = (s: string) => s.toLowerCase();
const MC_ABI = parseAbi(['struct Call3 { address target; bool allowFailure; bytes callData; }', 'function aggregate3(Call3[] calls) payable returns (bytes)']);

/** Hub with two factories: F2 (Uniswap V2, kind 0, has a counter) and F3 (Uniswap V3, kind 1, none). */
function chain(o: Partial<FakeChainOptions> = {}): FakeChain {
  return new FakeChain({ head: 1000, finalized: 900, hub: HUB, factoryCount: 2, counters: { [F2]: 0 }, ...o, logs: [factoryLog(HUB, F2, 0, 5), factoryLog(HUB, F3, 1, 6), ...(o.logs ?? [])] });
}
const up = (c: FakeChain, store: IndexStore, o: Partial<IndexOptions> = {}) => updateIndex({ chainId: CHAIN, rpc: c, store, hub: HUB, ...o });
const build = (c: FakeChain, store: IndexStore, o: Partial<IndexOptions> = {}) => buildIndex({ chainId: CHAIN, rpc: c, store, hub: HUB, ...o });
const cov = (d: Discovery, source: Address) => d.coverage.find((x) => lc(x.source) === lc(source));
/** Logs of `source` the fake holds inside [from, to]: the oracle for a cursor's count. */
const inFake = (c: FakeChain, source: string, from: number, to: number) => c.logs.filter((l) => lc(l.address) === lc(source) && l.block >= from && l.block <= to).length;
/** The last cursor op of each source in a store. */
async function lastCursors(store: IndexStore): Promise<Map<string, CursorOp>> {
  const m = new Map<string, CursorOp>();
  for (const op of await store.load(CHAIN)) if (op.o === 'c') m.set(lc(op.source), op);
  return m;
}
/** The recent-window floor, computed from the fake's own timestamps (2 s per block unless blockTime). */
const floorFor = (target: number, secondsPerBlock: number, days = 7) => {
  const n = Math.min(100_000, target);
  return Math.max(0, target - Math.ceil((days * 86_400 * n) / (n * secondsPerBlock)));
};

/** A store whose N-th append and every one after it fail (a full disk, a crash). */
class BreakAt implements IndexStore {
  n = 0;
  readonly inner = new MemoryStore();
  constructor(readonly at: number) {}
  load(c: number) { return this.inner.load(c); }
  async append(c: number, ops: readonly IndexOp[]) {
    if (++this.n >= this.at) throw new Error('disk full');
    return this.inner.append(c, ops);
  }
}

// Mutant: index.ts `const p = (m.get(chainId) ?? Promise.resolve()).then(f, f);` -> `const p = f();` -> both runs
// load the empty store at once and the second scans everything again (3 getLogs, not 0).
test('[unit] two concurrent updateIndex on one store run one after the other: the second makes no getLogs', async () => {
  const logs = [v2Log(F2, tk(1), tk(2), pair(1), 300)];
  const a = chain({ logs, counters: { [F2]: 1 } }), b = chain({ logs, counters: { [F2]: 1 } });
  const store = new MemoryStore();
  const [da, db] = await Promise.all([up(a, store), up(b, store)]);
  assert.equal(a.count('eth_getLogs'), 3);
  assert.equal(b.count('eth_getLogs'), 0);
  assert.equal(da.complete, true);
  assert.equal(db.complete, true);
});

// Mutant: index.ts `k!.from === 0 && k!.to >= target` kept, but walk down `k.from - 1 : t.target;` -> `k.from - 1 : t.target - 1;`
// -> the target block is never scanned (toBlock 899, the venue at 900 is missing).
// Mutant: index.ts `dir: 'down', from: floor, to: top` -> `dir: 'down', from: floor + 1, to: top` -> block 0 is skipped.
// Mutant: index.ts `dir: 'up', from: to + 1,` -> `dir: 'up', from: to + 2,` -> the block after the old tip is skipped.
test('[range] the cursor reaches block 0 and the target: logs at 0 and at the target enter, target + 1 waits for the next run', async () => {
  const logs = [v2Log(F2, tk(1), tk(2), pair(1), 0), v2Log(F2, tk(3), tk(4), pair(2), 900), v2Log(F2, tk(5), tk(6), pair(3), 901)];
  const c = new FakeChain({ head: 1000, finalized: 900, hub: HUB, factoryCount: 2, counters: { [F2]: 2 }, logs: [factoryLog(HUB, F2, 0, 0), factoryLog(HUB, F3, 1, 900), ...logs] });
  const store = new MemoryStore();
  const d1 = await up(c, store);
  assert.deepEqual([cov(d1, HUB)?.fromBlock, cov(d1, HUB)?.toBlock, cov(d1, HUB)?.logs], [0, 900, 2]);
  assert.deepEqual([cov(d1, F2)?.fromBlock, cov(d1, F2)?.toBlock, cov(d1, F2)?.logs], [0, 900, 2]);
  assert.equal((await searchIndex({ chainId: CHAIN, store }, tk(1))).length, 1);
  assert.equal((await searchIndex({ chainId: CHAIN, store }, tk(3))).length, 1);
  assert.equal((await searchIndex({ chainId: CHAIN, store }, tk(5))).length, 0);
  assert.equal(d1.complete, true);
  c.finalized = 950;
  c.o.counters = { [F2]: 3 };
  const d2 = await up(c, store);
  assert.equal((await searchIndex({ chainId: CHAIN, store }, tk(5))).length, 1);
  assert.deepEqual([cov(d2, F2)?.toBlock, cov(d2, F2)?.logs], [950, 3]);
  assert.equal(d2.complete, true);
});

// Mutant: index.ts `[...(groups.get(k.to) ?? []), s]` -> `[s]` -> only the last source of a shared tip walks up (F2 stays at 900).
// Mutant: index.ts `for (const [to, group] of groups) {` -> one group per source -> 3 getLogs instead of 2.
test('[unit] warm run: sources sharing a tip walk up in one getLogs (Hub apart), and a run with nothing new makes none', async () => {
  const c = chain({ logs: [v2Log(F2, tk(1), tk(2), pair(1), 300)], counters: { [F2]: 1 } });
  const store = new MemoryStore();
  assert.equal((await up(c, store)).complete, true);
  c.finalized = 950;
  c.head = 1050;
  c.logs.push(v3Log(F3, tk(3), tk(4), pair(2), 920));
  const before = c.getLogsRanges().length;
  const d = await up(c, store);
  const calls = c.calls.filter((x) => x.method === 'eth_getLogs').slice(before).map((x) => x.params[0] as { fromBlock: string; toBlock: string; address: string | string[] });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((x) => [parseInt(x.fromBlock, 16), parseInt(x.toBlock, 16)]), [[901, 950], [901, 950]]);
  assert.equal(lc(calls[0].address as string), lc(HUB));
  assert.deepEqual((calls[1].address as string[]).map(lc).sort(), [lc(F2), lc(F3)].sort());
  assert.equal(d.complete, true);
  assert.equal(cov(d, F3)?.toBlock, 950);
  assert.equal((await searchIndex({ chainId: CHAIN, store }, tk(3))).length, 1);
  const n = c.count('eth_getLogs');
  await up(c, store);
  assert.equal(c.count('eth_getLogs'), n);
});

// Mutant: index.ts `if (cur.hash !== null && tips.get(cur.to) === lc(cur.hash)) continue;` -> `if (cur.hash !== null) continue;`
// -> the orphaned venue stays and the cursors are not rolled back (to stays 900, the new venue at 880 is never read).
// Mutant: index.ts `kept.get(keep)!, cur.large` -> `null, cur.large` -> the rolled-back cursor has no hash and the
// next stopped run rolls it back 64 blocks again (836 -> 772).
test('[vector] reorg under the tip: cursors roll back to tip - 64 with that block\'s hash, once; the orphaned venue goes, the new one enters', async () => {
  const c = chain({ logs: [v2Log(F2, tk(1), tk(2), pair(1), 800), v2Log(F2, tk(3), tk(4), pair(2), 870)], counters: { [F2]: 2 } });
  const store = new MemoryStore();
  assert.equal((await up(c, store)).complete, true);
  c.reorg(850, 'b', [v2Log(F2, tk(5), tk(6), pair(3), 880)]);
  c.finalized = 950;
  c.head = 1050;
  // Stopped right after the rollback: blockNumber, finalized, the tip, block 836.
  const d2 = await up(c, store, { maxRequests: 4 });
  assert.equal(d2.run?.stopped, 'requests');
  const k2 = await lastCursors(store);
  for (const s of [HUB, F2, F3]) assert.deepEqual([k2.get(lc(s))?.from, k2.get(lc(s))?.to, k2.get(lc(s))?.hash], [0, 836, c.hashOf(836)], s);
  const drops = (await store.load(CHAIN)).filter((x) => x.o === 'd');
  assert.deepEqual(drops.map((x) => (x as { after: number }).after), [836, 836, 836]);
  // A second stopped run does not roll back again.
  await up(c, store, { maxRequests: 4 });
  const k3 = await lastCursors(store);
  for (const s of [HUB, F2, F3]) assert.equal(k3.get(lc(s))?.to, 836, s);
  const d4 = await up(c, store);
  assert.equal(d4.complete, true);
  assert.deepEqual((await searchIndex({ chainId: CHAIN, store }, tk(3))), []);
  assert.equal((await searchIndex({ chainId: CHAIN, store }, tk(5)))[0]?.venues[0]?.block, 880);
  assert.equal((await searchIndex({ chainId: CHAIN, store }, tk(1)))[0]?.venues[0]?.block, 800);
  assert.equal(cov(d4, F2)?.logs, 2);
});

// Mutant: index.ts `if (keep < cur.from) {` -> `if (false) {` -> the cursor becomes [870, 836] with block 836's hash
// (and one more getBlock) instead of the empty cursor anchored at the target.
test('[range] a cursor shorter than the rollback depth with an unconfirmed tip becomes an empty cursor anchored at the target', async () => {
  const c = chain();
  const store = new MemoryStore();
  await store.append(CHAIN, [{ o: 'c', source: HUB, kind: HUB_KIND, from: 870, to: 900, hash: `0x${'0'.repeat(64)}`, large: false }]);
  // blockNumber, finalized, the tip, then getCode: the run stops before the Hub's walk.
  const d = await up(c, store, { maxRequests: 4 });
  assert.equal(d.run?.stopped, 'requests');
  const ops = await store.load(CHAIN);
  assert.deepEqual(ops.slice(1), [{ o: 'd', source: HUB, after: 836 }, { o: 'c', source: HUB, kind: HUB_KIND, from: 901, to: 900, hash: c.hashOf(900), large: false }, { o: 't', after: 836 }]);
  assert.equal(c.count('eth_getBlockByNumber'), 2);
  const full = await up(c, store);
  assert.equal(full.complete, true);
  assert.deepEqual([cov(full, HUB)?.fromBlock, cov(full, HUB)?.logs], [0, 2]);
});

// Mutant: index.ts `const st2 = materialize(c.all);` -> `const st2 = st;` -> the walk down writes the old tip (999000) back
// over the cursor the walk up just moved to 1000000.
test('[unit] buildIndex after a new target: the walk down keeps the tip the walk up just reached', async () => {
  const c = new FakeChain({ head: 1_000_000, finalized: 999_000, hub: HUB, factoryCount: 2, counters: { [F2]: 3 }, logs: [
    factoryLog(HUB, F2, 0, 5), factoryLog(HUB, F3, 1, 6),
    v2Log(F2, tk(1), tk(2), pair(1), 100), v2Log(F2, tk(3), tk(4), pair(2), 800_000), v2Log(F2, tk(5), tk(6), pair(3), 998_000),
  ] });
  const store = new MemoryStore();
  const d1 = await up(c, store, { smallMax: 2 });
  assert.equal(cov(d1, F2)?.fromBlock, floorFor(999_000, 2));
  c.logs.push(v2Log(F2, tk(7), tk(8), pair(4), 999_500));
  c.o.counters = { [F2]: 4 };
  c.finalized = 1_000_000;
  c.head = 1_001_000;
  const d2 = await build(c, store, { smallMax: 2 });
  assert.deepEqual([cov(d2, F2)?.fromBlock, cov(d2, F2)?.toBlock, cov(d2, F2)?.logs, cov(d2, F2)?.complete], [0, 1_000_000, 4, true]);
  assert.equal(d2.complete, true);
  assert.deepEqual(d2.layer2, { pending: 0, done: 1 });
});

// Mutant: index.ts `const multicall = typeof code === 'string' && code !== '0x' && code.length > 2;` -> `const multicall = true;`
// -> no error is recorded and eth_call is sent to an address with no code.
// Mutant: index.ts `if (!multicall) return;` -> `if (false) return;` -> the symbols are tried through the missing Multicall3.
test('[vector] no Multicall3 at the target: an error in run.errors, no eth_call, tokens unread, never complete', async () => {
  const c = chain({ noMulticall: true, logs: [v2Log(F2, tk(1), tk(2), pair(1), 300)], counters: { [F2]: 1 }, tokens: { [tk(1)]: { symbol: { string: 'AAA' } } } });
  const store = new MemoryStore();
  const d = await up(c, store);
  assert.equal(c.count('eth_call'), 0);
  assert.ok(d.run?.errors.some((e) => e.includes(`Multicall3 ${MULTICALL3} has no code at block 900`)), String(d.run?.errors));
  assert.equal(d.complete, false);
  assert.deepEqual(d.tokens, { known: 2, symbolRead: 0, symbolFailed: 0, unread: 2 });
  assert.deepEqual([cov(d, F2)?.toBlock, cov(d, F2)?.logs, cov(d, F2)?.counter], [900, 1, null]);
  assert.deepEqual(d.factories, { admitted: null, seen: 2, match: false });
});

// Mutant: index.ts `const match = admitted !== null && seenF === admitted;` -> `seenF <= admitted` -> a Hub admitting 3
// factories with 2 Factory_ logs seen matches.
// Mutant: same line -> `seenF >= admitted` -> a Hub admitting 1 with 2 seen matches.
test('[range] factories match only when the Factory_ logs seen equal factoryCount(); a reverting count is absent, not zero', async () => {
  const want: [number | 'revert', number | null, boolean][] = [[1, 1, false], [2, 2, true], [3, 3, false], ['revert', null, false]];
  for (const [n, admitted, match] of want) {
    const d = await up(chain({ factoryCount: n }), new MemoryStore());
    assert.deepEqual(d.factories, { admitted, seen: 2, match }, String(n));
    assert.equal(d.complete, match, String(n));
  }
});

// Mutant: index.ts `const seenF = st.factories.size;` -> `const seenF = coverage[0]?.logs ?? 0;` -> the refreshed factory
// counts twice (2 Factory_ logs) and match is false.
// Mutant: store.ts `if (c && f.block >= c.from && f.block <= c.to) out.factories.set(` -> `if (c && f.block >= c.from && f.block <= c.to && !out.factories.has(lc(f.factory))) out.factories.set(`
// -> the first kind wins: F2 is scanned as V2 and the V3 venue is never found.
test('[vector] a factory refreshed by the Hub counts once and is scanned with the kind of its last Factory_ log', async () => {
  const c = new FakeChain({ head: 1000, finalized: 900, hub: HUB, factoryCount: 1, logs: [
    factoryLog(HUB, F2, 0, 5), factoryLog(HUB, F2, 1, 7), v3Log(F2, tk(1), tk(2), pair(1), 300), v2Log(F2, tk(3), tk(4), pair(2), 310),
  ] });
  const store = new MemoryStore();
  const d = await up(c, store);
  assert.deepEqual(d.factories, { admitted: 1, seen: 1, match: true });
  assert.equal(cov(d, HUB)?.logs, 2);
  assert.deepEqual(d.coverage.map((x) => [lc(x.source), x.kind, x.logs]), [[lc(HUB), HUB_KIND, 2], [lc(F2), 1, 1]]);
  assert.equal((await searchIndex({ chainId: CHAIN, store }, tk(1)))[0]?.venues[0]?.kind, 1);
  assert.deepEqual(await searchIndex({ chainId: CHAIN, store }, tk(3)), []);
  assert.equal(d.complete, true);
});

// Mutant: index.ts `k!.malformed === 0 && ` -> `` -> a source with a malformed log (and no counter) is complete.
test('[vector] a malformed creation log and a malformed Factory_ log are counted, the valid ones kept, and the index is not complete', async () => {
  const bad: FakeLog = { ...v3Log(F3, tk(1), tk(2), pair(1), 300, 1), topics: [v3Log(F3, tk(1), tk(2), pair(1), 300).topics[0], `0x${'f'.repeat(24)}${tk(1).slice(2)}`, v3Log(F3, tk(1), tk(2), pair(1), 300).topics[2], word(500)] };
  const badHub: FakeLog = { ...factoryLog(HUB, F4, 0, 7), data: `${word(300)}${word(0).slice(2)}` as Hex };
  const c = chain({ logs: [v3Log(F3, tk(3), tk(4), pair(2), 200), bad, badHub] });
  const store = new MemoryStore();
  const d = await up(c, store);
  assert.deepEqual([cov(d, F3)?.logs, cov(d, F3)?.malformed, cov(d, F3)?.counter, cov(d, F3)?.complete], [2, 1, null, false]);
  assert.deepEqual([cov(d, HUB)?.logs, cov(d, HUB)?.malformed, cov(d, HUB)?.complete], [3, 1, false]);
  assert.deepEqual(d.factories, { admitted: 2, seen: 2, match: true });
  assert.equal((await searchIndex({ chainId: CHAIN, store }, tk(3))).length, 1);
  assert.deepEqual(await searchIndex({ chainId: CHAIN, store }, tk(1)), []);
  assert.equal(d.complete, false);
});

// Mutant: index.ts `&& (counter === null || k!.logs === counter)` -> `` -> a node that silently drops a log gives a complete index.
test('[vector] a node that silently cuts a log: logs differ from the counter and the source is not complete', async () => {
  const logs = [v2Log(F2, tk(1), tk(2), pair(1), 100), v2Log(F2, tk(3), tk(4), pair(2), 500), v2Log(F2, tk(5), tk(6), pair(3), 800)];
  const honest = await up(chain({ logs, counters: { [F2]: 3 } }), new MemoryStore());
  assert.deepEqual([cov(honest, F2)?.logs, cov(honest, F2)?.counter, cov(honest, F2)?.complete, honest.complete], [3, 3, true, true]);
  const cut = (_lo: number, _hi: number, out: object[]) => out.filter((l) => (l as { blockNumber: string }).blockNumber !== '0x1f4');
  const d = await up(chain({ logs, counters: { [F2]: 3 }, answer: cut }), new MemoryStore());
  assert.deepEqual([cov(d, F2)?.logs, cov(d, F2)?.counter, cov(d, F2)?.complete, d.complete], [2, 3, false, false]);
});

// Mutant: index.ts `else if (x.status === 'READ') symbolRead++; else symbolFailed++;` -> `else symbolRead++;` -> failed reads count as read.
// Mutant: index.ts discovery `if (k === ZERO) continue;` -> `if (false) continue;` -> the zero address counts as an unread token.
test('[range] 0, 1 and N creation events: per-source counts, distinct tokens, read and failed symbols match the fake', async () => {
  const N = 5;
  const many = Array.from({ length: N }, (_, i) => v2Log(F2, tk(2 * i), tk(2 * i + 1), pair(i), 100 + i));
  const one = v2Log(F5, ZERO, tk(0), pair(99), 400);
  const tokens = Object.fromEntries(Array.from({ length: 2 * N }, (_, i) => [tk(i), i % 3 === 0 ? { symbol: 'revert' as const, name: 'revert' as const } : { symbol: { string: `T${i}` } }]));
  const c = new FakeChain({ head: 1000, finalized: 900, hub: HUB, factoryCount: 3, counters: { [F2]: N, [F4]: 0, [F5]: 1 }, tokens, logs: [
    factoryLog(HUB, F2, 0, 5), factoryLog(HUB, F4, 0, 6), factoryLog(HUB, F5, 0, 7), ...many, one,
  ] });
  const store = new MemoryStore();
  const d = await up(c, store);
  assert.deepEqual(d.coverage.map((x) => [lc(x.source), x.logs, x.counter, x.complete]), [[lc(HUB), 3, null, true], [lc(F2), N, N, true], [lc(F4), 0, 0, true], [lc(F5), 1, 1, true]]);
  const failed = Array.from({ length: 2 * N }, (_, i) => i).filter((i) => i % 3 === 0).length;
  assert.deepEqual(d.tokens, { known: 2 * N, symbolRead: 2 * N - failed, symbolFailed: failed, unread: 0 });
  assert.equal(d.complete, true);
  const hit = await searchIndex({ chainId: CHAIN, store }, 'T4');
  assert.deepEqual(hit.map((x) => [lc(x.token), x.symbol, x.status, x.readAtBlock]), [[lc(tk(4)), 'T4', 'READ', 900]]);
  assert.equal((await searchIndex({ chainId: CHAIN, store }, tk(0)))[0]?.venues.length, 2);
});

// Mutant: index.ts `if (n !== null && n !== undefined) return n > smallMax;` -> `return n >= smallMax;` -> a source at exactly
// 250000 is large and starts at the recent floor.
// Mutant: index.ts `export const SMALL_SOURCE_MAX = 250_000;` -> `= 2_500_000;` -> 250001 is small and scanned from block 0.
test('[range] the counter decides: 250000 is small (from block 0), 250001 is large (layer 1 is the recent window)', async () => {
  const target = 999_000, floor = floorFor(target, 2);
  const logs = [v2Log(F2, tk(1), tk(2), pair(1), floor - 1), v2Log(F2, tk(3), tk(4), pair(2), floor)];
  const opts = (n: number) => ({ head: 1_000_000, finalized: target, counters: { [F2]: n }, logs });
  const small = await up(chain(opts(250_000)), new MemoryStore());
  assert.deepEqual([cov(small, F2)?.fromBlock, cov(small, F2)?.large, cov(small, F2)?.logs], [0, false, 2]);
  assert.deepEqual(small.layer2, { pending: 0, done: 0 });
  const store = new MemoryStore();
  const large = await up(chain(opts(250_001)), store);
  assert.deepEqual([cov(large, F2)?.fromBlock, cov(large, F2)?.large, cov(large, F2)?.logs, cov(large, F2)?.complete], [floor, true, 1, false]);
  assert.deepEqual(large.layer2, { pending: 1, done: 0 });
  assert.deepEqual(await searchIndex({ chainId: CHAIN, store }, tk(1)), []);
  assert.equal((await searchIndex({ chainId: CHAIN, store }, tk(3))).length, 1);
});

// Mutant: index.ts discovery `counter > smallMax` -> `counter > SMALL_SOURCE_MAX` -> a source the run scanned from block 0
// as small (counter under the caller's smallMax, above the default) is reported large and pending in layer 2.
// Mutant: index.ts indexStatus `discovery(st, null, null, o.smallMax ?? SMALL_SOURCE_MAX)` -> `discovery(st, null, null, SMALL_SOURCE_MAX)`
// -> indexStatus with the run's smallMax disagrees with the run.
// Mutant: index.ts run `errors: c.errors }, o.smallMax ?? SMALL_SOURCE_MAX)` -> `errors: c.errors }, SMALL_SOURCE_MAX)` -> the run
// reports with the default, not the smallMax it scanned with.
test('[unit] the reported large flag uses the caller\'s smallMax: a counter above the default but under smallMax is small', async () => {
  const target = 999_000, floor = floorFor(target, 2);
  const logs = [v2Log(F2, tk(1), tk(2), pair(1), floor - 1), v2Log(F2, tk(3), tk(4), pair(2), floor)];
  const store = new MemoryStore();
  const d = await up(chain({ head: 1_000_000, finalized: target, counters: { [F2]: 300_000 }, logs }), store, { smallMax: 1_000_000 });
  assert.deepEqual([cov(d, F2)?.fromBlock, cov(d, F2)?.large, cov(d, F2)?.logs, cov(d, F2)?.counter], [0, false, 2, 300_000]);
  assert.deepEqual(d.layer2, { pending: 0, done: 0 });
  const s = await indexStatus({ chainId: CHAIN, store, smallMax: 1_000_000 });
  assert.deepEqual([cov(s, F2)?.large, s.layer2], [false, { pending: 0, done: 0 }]);
});

// Mutant: index.ts discovery `counter > smallMax` -> `counter >= smallMax` -> a counter exactly at smallMax is reported large.
test('[range] the reported large flag at a caller\'s smallMax: a counter equal to it is small, one more is large', async () => {
  const target = 999_000, floor = floorFor(target, 2);
  const logs = [v2Log(F2, tk(1), tk(2), pair(1), floor - 1), v2Log(F2, tk(3), tk(4), pair(2), floor)];
  const run = (n: number) => up(chain({ head: 1_000_000, finalized: target, counters: { [F2]: n }, logs }), new MemoryStore(), { smallMax: 1_000_000 });
  const at = await run(1_000_000);
  assert.deepEqual([cov(at, F2)?.fromBlock, cov(at, F2)?.large, at.layer2], [0, false, { pending: 0, done: 0 }]);
  const over = await run(1_000_001);
  assert.deepEqual([cov(over, F2)?.fromBlock, cov(over, F2)?.large, over.layer2], [floor, true, { pending: 1, done: 0 }]);
});

// Mutant: index.ts `const large = new Set(sources.filter(isLarge).map((s) => lc(s.address)));` -> `new Set<string>();`
// -> the large source is scanned to block 0 by updateIndex.
// Mutant: index.ts `const floorOf = (s: Source) => (layer2 ||` -> `(false ||` -> buildIndex stops at the recent floor too.
test('[unit] smallMax: layer 1 leaves a large source pending at the recent floor, buildIndex takes it to block 0 and completes', async () => {
  const target = 999_000, floor = floorFor(target, 2);
  const c = chain({ head: 1_000_000, finalized: target, counters: { [F2]: 3 }, logs: [v2Log(F2, tk(1), tk(2), pair(1), 100), v2Log(F2, tk(3), tk(4), pair(2), 800_000), v2Log(F2, tk(5), tk(6), pair(3), 900_000)] });
  const store = new MemoryStore();
  const d1 = await up(c, store, { smallMax: 2 });
  assert.deepEqual([cov(d1, F2)?.fromBlock, cov(d1, F2)?.large, cov(d1, F2)?.logs], [floor, true, 2]);
  assert.deepEqual([d1.layer2, d1.complete], [{ pending: 1, done: 0 }, false]);
  assert.ok(c.getLogsRanges().every(([lo]) => lo >= floor || lo === 0), 'only the Hub and F3 go below the floor');
  const d2 = await build(c, store, { smallMax: 2 });
  assert.deepEqual([cov(d2, F2)?.fromBlock, cov(d2, F2)?.logs, cov(d2, F2)?.complete], [0, 3, true]);
  assert.deepEqual([d2.layer2, d2.complete], [{ pending: 0, done: 1 }, true]);
  assert.deepEqual(await indexStatus({ chainId: CHAIN, store }), (({ run: _r, ...x }) => x)(d2));
});

// Mutant: index.ts `if (!isL && logs > smallMax) { isL = true; grew = true; }` -> `if (false) { isL = true; grew = true; }`
// -> a source with no counter whose walk down finds more than smallMax logs goes on to block 0.
test('[range] no counter: a source found large during its walk down stops at the recent floor in layer 1', async () => {
  const target = 999_000, floor = floorFor(target, 2);
  const logs = [950_000, 960_000, 970_000, 750_000, 500_000].map((b, i) => v3Log(F3, tk(2 * i), tk(2 * i + 1), pair(i), b));
  const c = chain({ head: 1_000_000, finalized: target, logs });
  const store = new MemoryStore();
  const d = await up(c, store, { smallMax: 2, span: 100_000 });
  assert.deepEqual([cov(d, F3)?.fromBlock, cov(d, F3)?.large, cov(d, F3)?.logs, cov(d, F3)?.counter], [floor, true, 4, null]);
  assert.deepEqual(await searchIndex({ chainId: CHAIN, store }, tk(8)), []);
  assert.equal((await searchIndex({ chainId: CHAIN, store }, tk(6))).length, 1);
  const f3 = c.calls.filter((x) => x.method === 'eth_getLogs' && lc(String((x.params[0] as { address: unknown }).address)) === lc(F3));
  assert.equal(Math.min(...f3.map((x) => parseInt((x.params[0] as { fromBlock: string }).fromBlock, 16))), floor);
  assert.equal(d.layer2.pending, 1);
});

// Mutant: index.ts `Math.ceil(((o.recentDays` -> `Math.floor(((o.recentDays` -> at 11 s per block the floor moves up one block.
// Mutant: index.ts `export const RECENT_DAYS = 7;` -> `= 6;` -> the window is shorter at both block times.
// Mutant: index.ts `const dt = b ? t.timestamp - b.timestamp : NaN;` -> `const dt = b ? 2 * n : NaN;` -> the block time is assumed, not measured.
test('[range] the recent window is 7 days at the measured block time: the floor block is in, the one below is out', async () => {
  const target = 999_000;
  for (const bt of [2, 11]) {
    const floor = floorFor(target, bt);
    const c = chain({ head: 1_000_000, finalized: target, blockTime: bt, counters: { [F2]: 250_001 }, logs: [v2Log(F2, tk(1), tk(2), pair(1), floor - 1), v2Log(F2, tk(3), tk(4), pair(2), floor)] });
    const store = new MemoryStore();
    const d = await up(c, store);
    assert.equal(cov(d, F2)?.fromBlock, floor, `blockTime ${bt}`);
    assert.equal((await searchIndex({ chainId: CHAIN, store }, tk(3))).length, 1, `blockTime ${bt}`);
    assert.deepEqual(await searchIndex({ chainId: CHAIN, store }, tk(1)), [], `blockTime ${bt}`);
  }
  assert.deepEqual([floorFor(target, 2), floorFor(target, 11)], [696_600, 944_018]);
});

// Mutant: index.ts `unread.slice(i, i + SYMBOL_LOT)` -> `unread.slice(i)` -> all symbols are one read; a stop in its
// second eth_call loses the first lot.
// Mutant: index.ts `!st.tokens.has(k) && k !== ZERO` -> `!st.tokens.has(k)` -> symbol() is asked of the zero address.
test('[range] symbols in lots of 1500, each stored as read: a stop in the second lot keeps the first; the zero address is never read', async () => {
  const P = 751;
  const logs = [...Array.from({ length: P }, (_, i) => v2Log(F2, tk(2 * i), tk(2 * i + 1), pair(i), 10 + i)), v2Log(F2, ZERO, tk(0), pair(P), 800)];
  const mk = () => chain({ logs, counters: { [F2]: P + 1 } });
  const ref = mk();
  const full = await up(ref, new MemoryStore());
  assert.deepEqual(full.tokens, { known: 2 * P, symbolRead: 0, symbolFailed: 2 * P, unread: 0 });
  const targets = ref.calls.filter((x) => x.method === 'eth_call').flatMap((x) => (decodeFunctionData({ abi: MC_ABI, data: (x.params[0] as { data: Hex }).data }).args[0] as readonly { target: Address }[]).map((s) => lc(s.target)));
  assert.equal(targets.filter((t) => t === lc(ZERO)).length, 0);
  assert.equal(targets.length, 3 + 2 + 2 * 2 * P);
  const c = mk();
  const store = new MemoryStore();
  const cut = await up(c, store, { maxRequests: full.run!.requests - 1 });
  assert.equal(cut.run?.stopped, 'requests');
  assert.deepEqual(cut.tokens, { known: 2 * P, symbolRead: 0, symbolFailed: 1500, unread: 2 * P - 1500 });
  const rest = await up(c, store);
  assert.deepEqual([rest.tokens.unread, rest.complete], [0, true]);
});

// Mutant: index.ts `await append(c, [...ops, cursorOp(s, lo, hiEdge, hash, isL)]);` -> `await append(c, [cursorOp(s, lo, hiEdge, hash, isL)]); await append(c, ops);`
// -> a failure between the two appends leaves a cursor claiming a range whose venues were never stored.
test('[fuzz] a store failing at every possible append: every stored cursor holds every log of its range', async () => {
  const logs = [v2Log(F2, tk(1), tk(2), pair(1), 50), v2Log(F2, tk(3), tk(4), pair(2), 450), v2Log(F2, tk(5), tk(6), pair(3), 700), v3Log(F3, tk(7), tk(8), pair(4), 250), v3Log(F3, tk(9), tk(10), pair(5), 850)];
  const ref = new BreakAt(Infinity);
  await up(chain({ logs, counters: { [F2]: 3 } }), ref, { span: 300 });
  assert.ok(ref.n > 6);
  for (let at = 1; at <= ref.n; at++) {
    const c = chain({ logs, counters: { [F2]: 3 } });
    const store = new BreakAt(at);
    const d = await up(c, store, { span: 300 });
    assert.ok(d.run!.errors.some((e) => e.includes('disk full')), `append ${at}`);
    assert.equal(d.complete, false, `append ${at}`);
    for (const [s, k] of materialize(await store.inner.load(CHAIN)).cursors) {
      if (k.from > k.to) continue;
      assert.equal(k.logs, inFake(c, s, k.from, k.to), `append ${at}: ${s} [${k.from}, ${k.to}]`);
    }
  }
});

// Mutant: index.ts `if (e instanceof MeterStop) c.stopped = e.reason; else c.errors.push(why(e));` -> `c.errors.push(why(e));`
// -> a run stopped by the request cap reports an error and no stop.
// Mutant: index.ts `if (r.stop === 'budget' || r.stop === 'requests') c.stopped = r.stop;` -> `if (false) c.stopped = r.stop;`
// -> a walk cut by the cap, with nothing left to read after it, ends as neither stopped nor complete.
test('[fuzz] runs cut at any request cap resume to the same index as one uncapped run, and every cut run says it stopped', async () => {
  const logs = [v2Log(F2, tk(1), tk(2), pair(1), 50), v2Log(F2, tk(3), tk(4), pair(2), 450), v2Log(F2, tk(5), tk(6), pair(3), 700), v3Log(F3, tk(7), tk(8), pair(4), 250), v3Log(F3, tk(9), tk(10), pair(5), 850)];
  const tokens = { [tk(1)]: { symbol: { string: 'AAA' } }, [tk(7)]: { name: { bytes32: 'Seven' } }, [tk(9)]: { symbol: 'revert' as const } };
  const fixtures: [string, () => FakeChain][] = [
    ['two factories', () => chain({ logs, tokens, counters: { [F2]: 3 } })],
    ['one empty factory', () => new FakeChain({ head: 1000, finalized: 900, hub: HUB, factoryCount: 1, logs: [factoryLog(HUB, F3, 1, 6)] })],
  ];
  for (const [name, mk] of fixtures) {
    const ref = new MemoryStore();
    const whole = await up(mk(), ref, { span: 200 });
    assert.equal(whole.complete, true, name);
    const want = await indexStatus({ chainId: CHAIN, store: ref });
    for (let k = 6; k <= 12; k++) {
      const c = mk();
      const store = new MemoryStore();
      let runs = 0;
      for (;;) {
        const d = await up(c, store, { span: 200, maxRequests: k });
        runs++;
        if (d.complete) break;
        assert.deepEqual([d.run?.stopped, d.run?.errors], ['requests', []], `${name}, cap ${k}, run ${runs}`);
        assert.ok(runs < 60, `${name}, cap ${k}: no progress`);
      }
      assert.deepEqual(await indexStatus({ chainId: CHAIN, store }), want, `${name}, cap ${k}`);
      assert.deepEqual(await searchIndex({ chainId: CHAIN, store }, 'aaa'), await searchIndex({ chainId: CHAIN, store: ref }, 'aaa'), `${name}, cap ${k}`);
    }
  }
  assert.equal((await searchIndex({ chainId: CHAIN, store: (await (async () => { const s = new MemoryStore(); await up(fixtures[0][1](), s); return s; })()) }, 'seven'))[0]?.status, 'READ');
});

/** The fake behind a hook: `hook` may throw or delay a request before the fake answers it. */
const via = (c: FakeChain, hook: (method: string, params: unknown[]) => Promise<void> | void) =>
  ({ request: async (a: { method: string; params?: unknown[] }) => { await hook(a.method, a.params ?? []); return c.request(a); } });
const getLogsOf = (params: unknown[]) => [(params[0] as { address: string | string[] }).address].flat().map(lc);

// Mutant: index.ts inParallel `Promise.allSettled(` and the rethrow -> `Promise.all(` -> updateIndex resolves while F2's
// walk down still has a getLogs in flight, and its venue and cursor land in the store after the lock is released.
test('[vector] a walk down that throws (recent floor unreadable) does not release the store while another walk still writes', async () => {
  const logs = [v2Log(F2, tk(1), tk(2), pair(1), 300), ...[400, 410, 420].map((b, i) => v3Log(F3, tk(10 + 2 * i), tk(11 + 2 * i), pair(10 + i), b))];
  const c = chain({ logs, counters: { [F2]: 1 } });
  const store = new MemoryStore();
  // F3 (no counter) is found large on its walk down, so the recent floor is measured there: block 0 fails.
  // F2's getLogs answers 50 ms late, after F3's walk has thrown.
  const rpc = via(c, async (method, params) => {
    if (method === 'eth_getBlockByNumber' && params[0] === '0x0') throw new Error('block 0: timeout');
    if (method === 'eth_getLogs' && getLogsOf(params).includes(lc(F2))) await new Promise((r) => setTimeout(r, 50));
  });
  const d = await updateIndex({ chainId: CHAIN, rpc, store, hub: HUB, smallMax: 2 });
  const atReturn = (await store.load(CHAIN)).length;
  await new Promise((r) => setTimeout(r, 100));
  assert.equal((await store.load(CHAIN)).length, atReturn);
  assert.match(d.run!.errors.join('\n'), /block 0: timeout/);
  assert.equal(cov(d, F2)?.logs, 1);
  assert.equal((await searchIndex({ chainId: CHAIN, store }, tk(1))).length, 1);
});

// Mutant: index.ts `x.o === 'c' && x.kind === HUB_KIND && lc(x.source) !== lc(hub)` -> `false` -> the run for Hub B
// takes Hub A's factory F2 as one of B's: F2 and its venue come back as B's, and seen 2 against B's factoryCount() 1.
// Mutant: index.ts `lc(x.source) !== lc(hub)` -> `x.source !== hub` -> the same Hub in its checksummed case is refused.
test('[vector] a store that holds another Hub\'s index is refused, not mixed; the same Hub in any case resumes', async () => {
  // Addresses with hex letters, so that the case of the Hub's address is a real difference.
  const HUB_A = addr(0xabcd), HUB_B = addr(0xbcde);
  const a = new FakeChain({ head: 1000, finalized: 900, hub: HUB_A, factoryCount: 1, counters: { [F2]: 1 }, logs: [factoryLog(HUB_A, F2, 0, 5), v2Log(F2, tk(1), tk(2), pair(1), 300)] });
  const store = new MemoryStore();
  assert.equal((await updateIndex({ chainId: CHAIN, rpc: a, store, hub: HUB_A })).complete, true);
  const before = (await store.load(CHAIN)).length;
  const b = new FakeChain({ head: 1000, finalized: 900, hub: HUB_B, factoryCount: 1, logs: [factoryLog(HUB_B, F4, 1, 5), v3Log(F4, tk(3), tk(4), pair(2), 300)] });
  await assert.rejects(updateIndex({ chainId: CHAIN, rpc: b, store, hub: HUB_B }), (e: Error) => e.message.includes(HUB_A) && e.message.includes(HUB_B));
  assert.equal(b.calls.length, 0);
  assert.equal((await store.load(CHAIN)).length, before);
  const checksummed = getAddress(HUB_A);
  assert.notEqual(checksummed, HUB_A);
  const d = await updateIndex({ chainId: CHAIN, rpc: a, store, hub: checksummed });
  assert.equal(d.complete, true);
  // Another store is a fresh namespace: Hub B indexes alone there.
  const db = await updateIndex({ chainId: CHAIN, rpc: b, store: new MemoryStore(), hub: HUB_B });
  assert.deepEqual([db.factories, db.coverage.map((x) => lc(x.source))], [{ admitted: 1, seen: 1, match: true }, [lc(HUB_B), lc(F4)]]);
});

// Mutant: index.ts `return k !== ZERO && (!x || transportFailed(x));` -> `return k !== ZERO && !x;` -> the token whose reads
// failed at the transport stays FAILED for ever and its symbol is never found.
// Mutant: symbols.ts transportFailed `!!x.reason?.includes(CALL_FAILED)` -> `x.status === 'FAILED'` -> the
// reverting token is read again on every run (one more eth_call).
// Mutant: symbols.ts callMany the pinned probe skipped and PinLost thrown on any failed single call -> the token whose
// own call failed (the pin still served) stops the text step: tk(2)'s revert is never stored.
// Mutant: index.ts discovery `if (!x || transportFailed(x)) unread++;` -> `if (!x) unread++;` -> tk(1)'s unmeasured text
// counts as failed (symbolFailed 2, unread 0) and the first run reports complete: true.
test('[vector] a token whose reads failed at the transport is read again next run; one that reverts is not', async () => {
  const logs = [v2Log(F2, tk(1), tk(2), pair(1), 300)];
  const c = chain({ logs, counters: { [F2]: 1 }, tokens: { [tk(1)]: { symbol: { string: 'GOOD' }, name: { string: 'Good' } }, [tk(2)]: { symbol: 'revert', name: 'revert' } } });
  const store = new MemoryStore();
  const t1 = lc(tk(1)).slice(2);
  let down = true;
  const rpc = via(c, (method, params) => {
    if (down && method === 'eth_call' && JSON.stringify(params).toLowerCase().includes(t1)) throw new Error('503 upstream');
  });
  const d1 = await updateIndex({ chainId: CHAIN, rpc, store, hub: HUB });
  // tk(1)'s text was never measured: it is unread, so the index is not complete until it is read.
  assert.deepEqual([d1.tokens, d1.complete], [{ known: 2, symbolRead: 0, symbolFailed: 1, unread: 1 }, false]);
  assert.deepEqual([(await indexStatus({ chainId: CHAIN, store })).tokens.unread, (await indexStatus({ chainId: CHAIN, store })).complete], [1, false]);
  assert.match((await searchIndex({ chainId: CHAIN, store }, tk(1)))[0]?.status ?? '', /FAILED/);
  assert.deepEqual(await searchIndex({ chainId: CHAIN, store }, 'good'), []);
  down = false;
  const calls = c.count('eth_call');
  const d2 = await updateIndex({ chainId: CHAIN, rpc, store, hub: HUB });
  // One eth_call for the Hub's reads, one for tk(1)'s symbol and name; tk(2) (reverted) is not asked again.
  assert.equal(c.count('eth_call') - calls, 2);
  assert.deepEqual([d2.tokens, d2.complete], [{ known: 2, symbolRead: 1, symbolFailed: 1, unread: 0 }, true]);
  const m = await searchIndex({ chainId: CHAIN, store }, 'good');
  assert.deepEqual([m.length, m[0]?.status, m[0]?.symbol, m[0]?.readAtBlock], [1, 'READ', 'GOOD', 900]);
  const calls3 = c.count('eth_call');
  await updateIndex({ chainId: CHAIN, rpc, store, hub: HUB });
  assert.equal(c.count('eth_call') - calls3, 1);
});

// Mutant: index.ts `return !!k && k.kind !== s.kind;` -> `return false;` -> F2 keeps its kind-0 cursor: the V3 venue it made
// before the refresh is never scanned and its kind-0 pair stays searchable.
// Mutant: index.ts `[{ o: 'd', source: s.address, after: -1 }, cursorOp(` -> `[cursorOp(` -> the rescan covers block 300 again
// and the kind-0 pair found by the old filter stays searchable.
test('[vector] a factory the Hub re-lists under another kind is scanned again from block 0 with the new kind; the old kind\'s venues go', async () => {
  const c = new FakeChain({ head: 1000, finalized: 900, hub: HUB, factoryCount: 1, logs: [
    factoryLog(HUB, F2, 0, 5), v2Log(F2, tk(1), tk(2), pair(1), 300), v3Log(F2, tk(3), tk(4), pair(2), 310),
  ] });
  const store = new MemoryStore();
  const d1 = await up(c, store);
  assert.deepEqual(d1.coverage.map((x) => [lc(x.source), x.kind, x.logs]), [[lc(HUB), HUB_KIND, 1], [lc(F2), 0, 1]]);
  assert.equal((await searchIndex({ chainId: CHAIN, store }, tk(1))).length, 1);
  c.logs.push(factoryLog(HUB, F2, 1, 950));
  c.finalized = 1000;
  c.head = 1100;
  const d2 = await up(c, store);
  assert.deepEqual(d2.coverage.map((x) => [lc(x.source), x.kind, x.fromBlock, x.toBlock, x.logs]), [[lc(HUB), HUB_KIND, 0, 1000, 2], [lc(F2), 1, 0, 1000, 1]]);
  assert.deepEqual(await searchIndex({ chainId: CHAIN, store }, tk(1)), []);
  const v = (await searchIndex({ chainId: CHAIN, store }, tk(3)))[0]?.venues;
  assert.deepEqual(v?.map((x) => [x.kind, x.block]), [[1, 310]]);
  assert.equal(d2.factories.match, true);
  // Same kind next run: no rescan from block 0.
  c.finalized = 1050;
  c.head = 1150;
  const n = c.getLogsRanges().length;
  await up(c, store);
  assert.ok(c.getLogsRanges().slice(n).every(([lo]) => lo > 1000));
});

// Mutant: index.ts scanSources `if (k.from > k.to || k.to <= t.target) continue;` -> `if (true) continue;` -> the venues at
// blocks 940 and 950 stay searchable next to asOfBlock 900.
// Mutant: index.ts scanSources `for (const k of st.cursors.values())` -> only the cursors of `sources` -> F5, whose Factory_
// log (block 930) went with the Hub's cut, keeps its venue at 940 searchable.
test('[vector] a finalized block below the stored tip: every cursor is cut to the new target, nothing above asOfBlock stays searchable', async () => {
  const logs = [v2Log(F2, tk(1), tk(2), pair(1), 100), v2Log(F2, tk(3), tk(4), pair(2), 950), factoryLog(HUB, F5, 0, 930), v2Log(F5, tk(7), tk(8), pair(3), 940)];
  const c = chain({ logs, finalized: 960, factoryCount: 3, counters: { [F2]: 2, [F5]: 1 } });
  const store = new MemoryStore();
  const d1 = await up(c, store);
  assert.deepEqual([d1.asOfBlock, cov(d1, F2)?.toBlock, cov(d1, F5)?.toBlock, d1.complete], [960, 960, 960, true]);
  // The node now answers a lower finalized block; block 960 keeps its hash, so the tip check rolls nothing back.
  c.finalized = 900;
  c.o.factoryCount = 2;
  c.o.counters = { [F2]: 1 };
  const d2 = await up(c, store);
  assert.equal(d2.asOfBlock, 900);
  assert.deepEqual(d2.coverage.map((x) => x.toBlock), d2.coverage.map(() => 900));
  assert.deepEqual([cov(d2, F2)?.logs, cov(d2, F5), d2.complete], [1, undefined, true]);
  assert.deepEqual((await searchIndex({ chainId: CHAIN, store }, tk(1))).length, 1);
  assert.deepEqual(await searchIndex({ chainId: CHAIN, store }, tk(3)), []);
  assert.deepEqual(await searchIndex({ chainId: CHAIN, store }, tk(7)), []);
  const st = materialize(await store.load(CHAIN));
  assert.ok([...st.cursors.values()].every((k) => k.to <= 900), 'no cursor above the target');
  // Back above: the cut range is walked up again.
  c.finalized = 960;
  c.o.factoryCount = 3;
  c.o.counters = { [F2]: 2, [F5]: 1 };
  const d3 = await up(c, store);
  assert.deepEqual([d3.asOfBlock, cov(d3, F2)?.logs, cov(d3, F5)?.logs, d3.complete], [960, 2, 1, true]);
  assert.equal((await searchIndex({ chainId: CHAIN, store }, tk(7))).length, 1);
});

// Mutant: index.ts `!st.factories.has(lc(k.source)) &&` -> `false &&` -> F5, registered at block 930, keeps its venue at
// block 100 searchable at asOfBlock 900, outside the Hub's registry there.
// Mutant: index.ts unlisted `[{ o: 'd', source: k.source, after: -1 }, cursorOp(` -> `[cursorOp(` -> the venue stays.
test('[vector] a finalized block below a factory\'s registration: its venues made before it go with it, and come back with it', async () => {
  const logs = [v2Log(F2, tk(1), tk(2), pair(1), 100), factoryLog(HUB, F5, 0, 930), v2Log(F5, tk(7), tk(8), pair(3), 100)];
  const c = chain({ logs, finalized: 960, factoryCount: 3, counters: { [F2]: 1, [F5]: 1 } });
  const store = new MemoryStore();
  const d1 = await up(c, store);
  assert.deepEqual([cov(d1, F5)?.logs, d1.complete, (await searchIndex({ chainId: CHAIN, store }, tk(7))).length], [1, true, 1]);
  c.finalized = 900;
  c.o.factoryCount = 2;
  const d2 = await up(c, store);
  assert.deepEqual([d2.asOfBlock, cov(d2, F5), cov(d2, F2)?.logs, d2.complete], [900, undefined, 1, true]);
  assert.deepEqual(await searchIndex({ chainId: CHAIN, store }, tk(7)), []);
  assert.equal((await searchIndex({ chainId: CHAIN, store }, tk(1))).length, 1);
  c.finalized = 960;
  c.o.factoryCount = 3;
  const d3 = await up(c, store);
  assert.deepEqual([cov(d3, F5)?.logs, d3.complete], [1, true]);
  assert.equal((await searchIndex({ chainId: CHAIN, store }, tk(7)))[0]?.venues[0]?.block, 100);
});

// Mutant: index.ts discovery `const sameRun = !!t && !!r && t.target === r.target && lc(t.hash) === lc(r.hash);` ->
// `const sameRun = !!t;` -> a run stopped before its RunOp reports target 950 with asOfBlock 900.
test('[unit] the reported target is the stored snapshot\'s: a run stopped before its Hub reads reports asOfBlock and target of the same block', async () => {
  const c = chain();
  const store = new MemoryStore();
  const d0 = await up(c, new MemoryStore(), { maxRequests: 2 });
  assert.deepEqual([d0.run?.stopped, d0.asOfBlock, d0.target], ['requests', null, null]);
  const d1 = await up(c, store);
  assert.deepEqual([d1.asOfBlock, d1.target?.target, d1.target?.hash, d1.target?.confirmations], [900, 900, c.hashOf(900), 64]);
  c.finalized = 950;
  // blockNumber, finalized, the tip, then getCode: the run stops at the Hub's walk, before its RunOp.
  const d2 = await up(c, store, { maxRequests: 4 });
  assert.equal(d2.run?.stopped, 'requests');
  assert.deepEqual([d2.asOfBlock, d2.target?.target, d2.target?.hash], [900, 900, c.hashOf(900)]);
  const d3 = await up(c, store);
  assert.deepEqual([d3.asOfBlock, d3.target?.target, d3.target?.hash, d3.target?.by], [950, 950, c.hashOf(950), 'finalized']);
});

// Mutant: index.ts cov `(counter === null ? !COUNTER_REQUIRED.has(kind) : k!.logs === counter)` -> `(counter === null || k!.logs === counter)`
// -> a V2 factory whose allPairsLength() does not answer is complete.
// Mutant: kinds.ts `COUNTER_REQUIRED = new Set([0, 5])` -> `new Set([0])` -> a Solidly factory without a count is complete.
test('[vector] a V2 or Solidly factory whose counter does not answer is not complete; a V3 factory with none, and a count of 0, still are', async () => {
  const logs = [v2Log(F2, tk(1), tk(2), pair(1), 100), v3Log(F3, tk(3), tk(4), pair(2), 200)];
  const d = await up(chain({ logs, counters: {} }), new MemoryStore());
  assert.deepEqual([cov(d, F2)?.logs, cov(d, F2)?.counter, cov(d, F2)?.complete, d.complete], [1, null, false, false]);
  assert.deepEqual([cov(d, F3)?.logs, cov(d, F3)?.counter, cov(d, F3)?.complete], [1, null, true]);
  const counted = await up(chain({ logs, counters: { [F2]: 1 } }), new MemoryStore());
  assert.deepEqual([cov(counted, F2)?.complete, counted.complete], [true, true]);
  const solidly = await up(chain({ logs: [...logs, factoryLog(HUB, F5, 5, 7)], factoryCount: 3, counters: { [F2]: 1 } }), new MemoryStore());
  assert.deepEqual([cov(solidly, F5)?.logs, cov(solidly, F5)?.counter, cov(solidly, F5)?.complete, solidly.complete], [0, null, false, false]);
  const empty = await up(chain({ logs: [...logs, factoryLog(HUB, F5, 5, 7)], factoryCount: 3, counters: { [F2]: 1, [F5]: 0 } }), new MemoryStore());
  assert.deepEqual([cov(empty, F5)?.logs, cov(empty, F5)?.counter, cov(empty, F5)?.complete, empty.complete], [0, 0, true, true]);
});

// Mutant: index.ts discovery `(!!r && Object.hasOwn(r.counters, lc(source)))` -> `true` -> F3's counter, never measured,
// reads as "no counter" and F3 (and the index) come out complete.
// Mutant: index.ts body `if (n !== null || (x?.ok ? x.data === '0x' : x?.reason === 'reverted')) runOp.counters[...] = n;`
// -> `runOp.counters[...] = n;` -> the transport failure is stored as "no counter": complete again.
// Mutant: index.ts body `x?.reason === 'reverted'` -> `false` -> a V3 factory whose allPoolsLength reverts is never complete.
// Mutant: index.ts body `x.data === '0x'` -> `false` -> a factory with no code (an empty answer) is never complete.
test('[vector] a kind-1 (Slipstream) factory whose counter read failed at the transport is not complete; a V3 one that reverts, or has no code, is', async () => {
  const logs = [v2Log(F2, tk(1), tk(2), pair(1), 100), v3Log(F3, tk(3), tk(4), pair(2), 200)];
  const c = chain({ logs, counters: { [F2]: 1, [F3]: 1 } });
  const f3 = lc(F3).slice(2);
  let down = true;
  const rpc = via(c, (method, params) => {
    if (down && method === 'eth_call' && JSON.stringify(params).toLowerCase().includes(f3)) throw new Error('503 upstream');
  });
  const store = new MemoryStore();
  const d1 = await updateIndex({ chainId: CHAIN, rpc, store, hub: HUB });
  assert.deepEqual([cov(d1, F3)?.logs, cov(d1, F3)?.counter, cov(d1, F3)?.complete, cov(d1, F2)?.complete, d1.complete], [1, null, false, true, false]);
  const s1 = await indexStatus({ chainId: CHAIN, store });
  assert.deepEqual([cov(s1, F3)?.complete, s1.complete], [false, false]);
  down = false;
  const d2 = await updateIndex({ chainId: CHAIN, rpc, store, hub: HUB });
  assert.deepEqual([cov(d2, F3)?.counter, cov(d2, F3)?.complete, d2.complete], [1, true, true]);
  // A wrong count is not "none" either: 2 counted, 1 seen.
  const off = await up(chain({ logs, counters: { [F2]: 1, [F3]: 2 } }), new MemoryStore());
  assert.deepEqual([cov(off, F3)?.counter, cov(off, F3)?.complete, off.complete], [2, false, false]);
  const reverts = await up(chain({ logs, counters: { [F2]: 1, [F3]: 'revert' } }), new MemoryStore());
  assert.deepEqual([cov(reverts, F3)?.counter, cov(reverts, F3)?.complete, reverts.complete], [null, true, true]);
  const noCode = await up(chain({ logs, counters: { [F2]: 1 } }), new MemoryStore());
  assert.deepEqual([cov(noCode, F3)?.counter, cov(noCode, F3)?.complete, noCode.complete], [null, true, true]);
  // No Multicall3: no counter was read, so a kind-1 factory is not complete.
  const noMc = await up(chain({ logs, counters: { [F2]: 1 }, noMulticall: true }), new MemoryStore());
  assert.deepEqual([cov(noMc, F3)?.counter, cov(noMc, F3)?.complete, noMc.complete], [null, false, false]);
});

// Mutant: index.ts `if (textsAfter !== Infinity) fix.push({ o: 't', after: textsAfter });` -> removed -> tk(3) keeps the
// text read at block 900 on the discarded branch ('OLD3') and is never read again.
// Mutant: index.ts `after: textsAfter` -> `after: -1` -> tk(1), read at block 800 below the rollback, is read again.
// Mutant: store.ts materialize `t.readAtBlock > op.after` -> `t.readAtBlock >= 0` -> the same.
test('[vector] reorg under the tip: token text read in the rolled-back range is read again, text read below it is kept', async () => {
  const keep = [v2Log(F2, tk(1), tk(2), pair(1), 700), v2Log(F2, tk(3), tk(4), pair(2), 870)];
  const c = chain({ logs: keep, finalized: 800, counters: { [F2]: 1 }, tokens: { [tk(1)]: { symbol: { string: 'ONE' } }, [tk(3)]: { symbol: { string: 'OLD3' } } } });
  const store = new MemoryStore();
  await up(c, store);
  c.finalized = 900;
  c.o.counters = { [F2]: 2 };
  assert.equal((await up(c, store)).complete, true);
  assert.equal((await searchIndex({ chainId: CHAIN, store }, 'old3'))[0]?.readAtBlock, 900);
  // Blocks from 850 get new hashes; the venue at 870 is on both branches, its token's text is not.
  c.reorg(850, 'b', [keep[1]]);
  c.o.tokens = { [tk(1)]: { symbol: { string: 'ONE' } }, [tk(3)]: { symbol: { string: 'NEW3' } } };
  c.finalized = 950;
  c.head = 1050;
  const d = await up(c, store);
  assert.equal(d.complete, true);
  assert.deepEqual(await searchIndex({ chainId: CHAIN, store }, 'old3'), []);
  assert.deepEqual((await searchIndex({ chainId: CHAIN, store }, 'new3')).map((m) => [lc(m.token), m.readAtBlock]), [[lc(tk(3)), 950]]);
  assert.equal((await searchIndex({ chainId: CHAIN, store }, 'one'))[0]?.readAtBlock, 800);
});

// Mutant: index.ts `const now = c.logsRead ? (await getBlock(c.m, c.rpc, t.target))?.hash ?? null : t.hash;` -> `const now = t.hash;`
// -> the venue read on branch b stays under branch a's hash: the next run's tip check passes and keeps it searchable.
// Mutant: index.ts discovery `valid && k!.hash !== null && !k!.anchor` -> `valid && !k!.anchor` -> the run
// and indexStatus after the moved hash say complete: true (the cursors count and span match) until the next run.
// Mutant: index.ts walk down `fetch: (lo, hi) => { c.logsRead = true; return getLogs(c.m, c.rpc, [s], lo, hi); },` -> `fetch: (lo, hi) => { return getLogs(c.m, c.rpc, [s], lo, hi); },`
// -> a first run (walks down only) is not checked.
test('[vector] the target\'s hash moves while the logs are read: the tips lose their hash and the next run scans the range again', async () => {
  const logs = [v2Log(F2, tk(1), tk(2), pair(1), 300)];
  const c = chain({ logs, counters: { [F2]: 1 } });
  const store = new MemoryStore();
  const ghost = v2Log(F2, tk(5), tk(6), pair(9), 890);
  let flipped = false;
  // The node answers the scan from branch b (block 880 up, with one more venue), then goes back to branch a.
  const rpc = via(c, (method) => { if (method === 'eth_getLogs' && !flipped) { flipped = true; c.reorg(880, 'b', [ghost]); } });
  const d1 = await updateIndex({ chainId: CHAIN, rpc, store, hub: HUB });
  assert.match(d1.run!.errors.join('\n'), /block 900: hash .* after the scan/);
  const k1 = await lastCursors(store);
  for (const s of [HUB, F2, F3]) assert.deepEqual([k1.get(lc(s))?.to, k1.get(lc(s))?.hash], [900, null], s);
  // Counts and ranges look whole, but a tip without its hash is not anchored: neither the run nor the status says complete.
  assert.deepEqual([cov(d1, F2)?.logs, cov(d1, F2)?.fromBlock, cov(d1, F2)?.toBlock], [2, 0, 900]);
  assert.equal(d1.complete, false);
  assert.equal(cov(d1, F2)?.complete, false);
  assert.equal(cov(d1, HUB)?.complete, false);
  assert.equal((await indexStatus({ chainId: CHAIN, store })).complete, false);
  c.reorg(880, 'a', []);
  const d2 = await updateIndex({ chainId: CHAIN, rpc, store, hub: HUB });
  assert.deepEqual(await searchIndex({ chainId: CHAIN, store }, tk(5)), []);
  assert.deepEqual([d2.run?.errors, cov(d2, F2)?.logs, d2.complete], [[], 1, true]);
  assert.equal((await indexStatus({ chainId: CHAIN, store })).complete, true);
});

// Mutant: index.ts lockKey `if (!(store instanceof FileStore)) return store;` -> `return store;` -> both runs load the empty
// file before either appends: both Hubs' cursors are stored and every later run on that directory is refused.
test('[vector] two FileStore instances on one directory and chain serialize: the second Hub is refused, not mixed', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'onchain-lock-'));
  try {
    const HUB_A = addr(0xabcd), HUB_B = addr(0xbcde);
    const a = new FakeChain({ head: 1000, finalized: 900, hub: HUB_A, factoryCount: 1, counters: { [F2]: 1 }, logs: [factoryLog(HUB_A, F2, 0, 5), v2Log(F2, tk(1), tk(2), pair(1), 300)] });
    const b = new FakeChain({ head: 1000, finalized: 900, hub: HUB_B, factoryCount: 1, logs: [factoryLog(HUB_B, F4, 1, 5)] });
    const r = await Promise.allSettled([
      updateIndex({ chainId: CHAIN, rpc: a, store: new FileStore(dir), hub: HUB_A }),
      updateIndex({ chainId: CHAIN, rpc: b, store: new FileStore(`${dir}/`), hub: HUB_B }),
    ]);
    assert.deepEqual(r.map((x) => x.status), ['fulfilled', 'rejected']);
    assert.match(String((r[1] as PromiseRejectedResult).reason), /holds the index of Hub/);
    const hubs = new Set((await new FileStore(dir).load(CHAIN)).filter((x) => x.o === 'c' && x.kind === HUB_KIND).map((x) => lc((x as CursorOp).source)));
    assert.deepEqual([...hubs], [lc(HUB_A)]);
    assert.equal((await updateIndex({ chainId: CHAIN, rpc: a, store: new FileStore(dir), hub: HUB_A })).complete, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Mutant: symbols.ts textOf `|| cut(sym) || cut(nam)` -> `` -> a token with one field read and the other lost to the
// transport is READ with no reason: counted as measured and never read again.
// Mutant: symbols.ts transportFailed `!!x.reason?.includes(CALL_FAILED)` -> `x.status === 'FAILED' && !!x.reason?.includes(CALL_FAILED)` -> the same.
test('[vector] a token with one of symbol() and name() lost to the transport stays unread, keeps the other, and is read again', async () => {
  const logs = [v2Log(F2, tk(1), tk(2), pair(1), 300)];
  const c = chain({ logs, counters: { [F2]: 1 }, tokens: { [tk(1)]: { symbol: { string: 'GOOD' }, name: { string: 'Good Name' } }, [tk(2)]: { symbol: { string: 'TWO' }, name: { string: 'Second' } } } });
  const store = new MemoryStore();
  const [t1, t2] = [tk(1), tk(2)].map((t) => lc(t).slice(2));
  let down = true;
  // tk(1)'s name() and tk(2)'s symbol() fail at the transport; their other field answers.
  const rpc = via(c, (method, params) => {
    const p = JSON.stringify(params).toLowerCase();
    if (down && method === 'eth_call' && ((p.includes(t1) && p.includes('06fdde03')) || (p.includes(t2) && p.includes('95d89b41')))) throw new Error('503 upstream');
  });
  const d1 = await updateIndex({ chainId: CHAIN, rpc, store, hub: HUB });
  assert.deepEqual([d1.tokens, d1.complete], [{ known: 2, symbolRead: 0, symbolFailed: 0, unread: 2 }, false]);
  assert.deepEqual((await searchIndex({ chainId: CHAIN, store }, 'good')).map((m) => [m.status, m.symbol, m.name]), [['READ', 'GOOD', null]]);
  assert.deepEqual((await searchIndex({ chainId: CHAIN, store }, 'second')).map((m) => [m.status, m.symbol, m.name]), [['READ', null, 'Second']]);
  down = false;
  const d2 = await updateIndex({ chainId: CHAIN, rpc, store, hub: HUB });
  assert.deepEqual([d2.tokens, d2.complete], [{ known: 2, symbolRead: 2, symbolFailed: 0, unread: 0 }, true]);
  assert.deepEqual((await searchIndex({ chainId: CHAIN, store }, 'goodname')).map((m) => [m.symbol, m.name]), [['GOOD', 'Good Name']]);
  assert.deepEqual((await searchIndex({ chainId: CHAIN, store }, 'two')).map((m) => [m.symbol, m.name]), [['TWO', 'Second']]);
});

// Mutant: index.ts append() `pushAll(c.all, ops)` -> `c.all.push(...ops)` -> the chunk of 200000 creation logs overflows the
// argument stack, run.errors holds a `store:` RangeError and the run ends short of complete.
test('[range] one chunk of 200000 creation logs of one source: appended whole, no store error, the cursor counts all of them', async () => {
  const N = 200_000;
  const logs: FakeLog[] = [];
  for (let i = 0; i < N; i++) logs.push(v2Log(F2, tk(1), tk(2), pair(i + 1), 300 + (i % 400), Math.floor(i / 400)));
  const c = chain({ logs, counters: { [F2]: N } });
  const store = new MemoryStore();
  const d = await up(c, store);
  assert.deepEqual(d.run?.errors, []);
  assert.equal(cov(d, F2)?.logs, N);
  assert.equal(d.complete, true);
  assert.equal(materialize(await store.load(CHAIN)).cursors.get(lc(F2))?.logs, N);
});

// Mutant: index.ts step 5 `const relisted = registered.filter(` -> `const relisted = sources.filter(` -> a factory re-listed under kind 6
// (no creation event, not in `sources`) is never compared: its old kind-0 venue stays searchable.
test('[vector] a factory re-listed under a kind with no creation event: the old kind\'s venues go, it is not covered, no second wipe', async () => {
  const c = new FakeChain({ head: 1000, finalized: 900, hub: HUB, factoryCount: 1, counters: { [F2]: 1 }, logs: [factoryLog(HUB, F2, 0, 5), v2Log(F2, tk(1), tk(2), pair(1), 300)] });
  const store = new MemoryStore();
  const d1 = await up(c, store);
  assert.equal(d1.complete, true);
  assert.equal((await searchIndex({ chainId: CHAIN, store }, tk(1))).length, 1);
  // Kind 6 has no creation event: the factory leaves the scanned sources.
  c.logs.push(factoryLog(HUB, F2, 6, 950));
  c.finalized = 1000;
  c.head = 1100;
  const d2 = await up(c, store);
  assert.deepEqual(await searchIndex({ chainId: CHAIN, store }, tk(1)), []);
  assert.deepEqual(d2.notCovered.map((x) => [lc(x.factory), x.kind]), [[lc(F2), 6]]);
  assert.equal(d2.complete, false);
  assert.equal((await lastCursors(store)).get(lc(F2))?.kind, 6);
  // The next run keeps the cursor of the new kind: nothing is dropped again, and nothing is scanned for it.
  c.finalized = 1050;
  c.head = 1150;
  const before = (await store.load(CHAIN)).length;
  const n = c.getLogsRanges().length;
  const d3 = await up(c, store);
  assert.deepEqual(d3.notCovered.map((x) => [lc(x.factory), x.kind]), [[lc(F2), 6]]);
  assert.deepEqual((await store.load(CHAIN)).slice(before).filter((x) => x.o === 'd' && lc((x as { source: string }).source) === lc(F2) && (x as { after: number }).after === -1), []);
  assert.ok(c.getLogsRanges().slice(n).every(([lo]) => lo > 1000));
});

// Mutant: index.ts scanSources `if (cut.length > 0 || [...st0.tokens.values()].some((x) => x.readAtBlock > t.target)) cut.push({ o: 't', after: t.target });` -> removed -> the symbol read at block 960 stays
// after the target went back to 900 (the token still answers to 'old1' and is not read again).
test('[vector] finalized lowered below a stored tip that keeps its hash: text read above the new target is read again, text read at or below it is kept', async () => {
  const logs = [v2Log(F2, tk(5), tk(6), pair(5), 700)];
  const c = chain({ logs, finalized: 800, counters: { [F2]: 1 }, tokens: { [tk(5)]: { symbol: { string: 'ONE5' } } } });
  const store = new MemoryStore();
  await up(c, store);
  // The target moves up to 960: a venue at 850 and one at 930 enter, their tokens are read at 960.
  c.logs.push(v2Log(F2, tk(1), tk(2), pair(1), 850), v2Log(F2, tk(3), tk(4), pair(3), 930));
  c.o.counters = { [F2]: 3 };
  c.o.tokens = { ...c.o.tokens, [tk(1)]: { symbol: { string: 'OLD1' } }, [tk(3)]: { symbol: { string: 'OLD3' } } };
  c.finalized = 960;
  c.head = 1100;
  assert.equal((await up(c, store)).complete, true);
  assert.equal((await searchIndex({ chainId: CHAIN, store }, 'old1'))[0]?.readAtBlock, 960);
  // The node's finalized block goes back to 900; block 960 keeps its hash, so no tip is rolled back.
  c.finalized = 900;
  c.o.counters = { [F2]: 2 };
  c.o.tokens = { ...c.o.tokens, [tk(1)]: { symbol: { string: 'NEW1' } }, [tk(5)]: { symbol: { string: 'CHANGED5' } } };
  const d = await up(c, store);
  assert.equal(d.complete, true);
  assert.deepEqual(await searchIndex({ chainId: CHAIN, store }, 'old1'), []);
  assert.deepEqual((await searchIndex({ chainId: CHAIN, store }, 'new1')).map((m) => [lc(m.token), m.readAtBlock]), [[lc(tk(1)), 900]]);
  assert.deepEqual((await searchIndex({ chainId: CHAIN, store }, 'one5')).map((m) => [lc(m.token), m.readAtBlock]), [[lc(tk(5)), 800]]);
  assert.deepEqual(await searchIndex({ chainId: CHAIN, store }, 'old3'), []);
});

// Mutant: index.ts scanSources `if (cut.length > 0 || [...st0.tokens.values()].some((x) => x.readAtBlock > t.target))` -> `if (cut.length > 0)`
// -> no cursor reaches the old target, so nothing is cut: tk(1) keeps the text read at block 1000 ('late') after the index
// completes at 950, and it is not read again.
// Mutant: index.ts scanSources `.some((x) => x.readAtBlock > t.target)) cut.push({ o: 't', after: t.target })` -> `.some((x) => x.readAtBlock >= 0)) cut.push({ o: 't', after: -1 })`
// -> tk(2), read at 900, is read again too: its reading is at block 950, not 900.
test('[vector] finalized lowered while every cursor stayed below it: text read above the new target is read again, text read at or below it is kept', async () => {
  const logs = [v2Log(F2, tk(1), tk(2), pair(1), 300)];
  const c = chain({ logs, counters: { [F2]: 1 }, tokens: { [tk(1)]: { symbol: { string: 'GOOD' } }, [tk(2)]: { symbol: 'revert', name: 'revert' } } });
  const store = new MemoryStore();
  const t1 = lc(tk(1)).slice(2);
  let down = true;
  const rpc = via(c, (method, params) => {
    if (down && method === 'eth_call' && JSON.stringify(params).toLowerCase().includes(t1)) throw new Error('503 upstream');
  });
  // Run 1 at 900: tk(1)'s reads fail at the transport (unread), tk(2) reverts (read at 900, kept).
  const d1 = await updateIndex({ chainId: CHAIN, rpc, store, hub: HUB });
  assert.deepEqual([d1.asOfBlock, d1.tokens.unread, d1.tokens.symbolFailed], [900, 1, 1]);
  // Run 2 at 1000: every getLogs above 900 fails, so every cursor stays at 900, but the text step reads tk(1) at 1000.
  down = false;
  c.o.tokens = { ...c.o.tokens, [tk(1)]: { symbol: { string: 'LATE' } } };
  c.o.failBlocks = new Map([[901, Infinity]]);
  c.finalized = 1000;
  c.head = 1100;
  const d2 = await updateIndex({ chainId: CHAIN, rpc, store, hub: HUB });
  assert.match(d2.run!.errors.join('\n'), /walk up/);
  assert.deepEqual([d2.asOfBlock, cov(d2, HUB)?.toBlock, cov(d2, F2)?.toBlock, cov(d2, F3)?.toBlock, d2.complete], [1000, 900, 900, 900, false]);
  assert.deepEqual((await searchIndex({ chainId: CHAIN, store }, 'late')).map((m) => [lc(m.token), m.readAtBlock]), [[lc(tk(1)), 1000]]);
  // Run 3 at 950 (block 1000 keeps its hash, the tips at 900 keep theirs): no cursor is above 950, so none is cut.
  c.o.failBlocks = undefined;
  c.o.tokens = { ...c.o.tokens, [tk(1)]: { symbol: { string: 'GOOD' } } };
  c.finalized = 950;
  const calls = c.count('eth_call');
  const d3 = await updateIndex({ chainId: CHAIN, rpc, store, hub: HUB });
  // One eth_call for the Hub's reads, one for tk(1) read again; tk(2), read at 900, is not asked again.
  assert.equal(c.count('eth_call') - calls, 2);
  assert.deepEqual([d3.asOfBlock, d3.complete, d3.run?.errors], [950, true, []]);
  assert.deepEqual(await searchIndex({ chainId: CHAIN, store }, 'late'), []);
  assert.deepEqual((await searchIndex({ chainId: CHAIN, store }, 'good')).map((m) => [lc(m.token), m.readAtBlock]), [[lc(tk(1)), 950]]);
  assert.deepEqual((await searchIndex({ chainId: CHAIN, store }, tk(2))).map((m) => [m.status, m.readAtBlock]), [['FAILED', 900]]);
});

// Mutant: index.ts step 1 `if (tips.get(cur.anchor.block) === lc(cur.anchor.hash)) {` -> `if (false) {` -> every run rolls the tip 964 (anchored to
// block 1000, which keeps its hash) back to 900 and walks [901, 964] again: F2 never passes 964 and the index never completes.
test('[vector] a stopped run leaves a tip without a hash below its target: with span 64 and few requests per run, repeated runs advance past it', async () => {
  const c = chain({ logs: [v2Log(F2, tk(1), tk(2), pair(1), 300), v2Log(F2, tk(3), tk(4), pair(2), 950)], counters: { [F2]: 1 } });
  const store = new MemoryStore();
  assert.equal((await up(c, store)).complete, true);
  c.finalized = 1000;
  c.head = 1100;
  c.o.counters = { [F2]: 2 };
  // 7 requests: the target and tip reads, the Hub's walk and reads, then one chunk of 64 blocks for F2 and F3.
  const tips: (number | null)[] = [];
  let d: Discovery | undefined;
  for (let i = 0; i < 6 && !d?.complete; i++) {
    d = await up(c, store, { span: 64, maxRequests: 7 });
    const k = (await lastCursors(store)).get(lc(F2));
    tips.push(k && k.hash === null ? k.to : null);
  }
  assert.ok(tips.includes(964), `a run must leave the unanchored tip 964: ${tips}`);
  assert.equal(d?.complete, true, `no run past the tip: ${tips}`);
  assert.deepEqual([cov(d!, F2)?.toBlock, cov(d!, F2)?.logs], [1000, 2]);
  assert.equal((await searchIndex({ chainId: CHAIN, store }, tk(3))).length, 1);
});

// Mutant: index.ts step 1 `if (tips.get(cur.anchor.block) === lc(cur.anchor.hash)) {` -> `if (true) {` -> the reorged block 1000 still counts as the tip's
// anchor: F2 keeps tip 964 and the venue read at 950 on the orphaned branch stays searchable and the one at 955 is never read.
test('[vector] a stopped run leaves a tip without a hash below its target, then that target block is reorged: the tip still rolls back', async () => {
  const c = chain({ logs: [v2Log(F2, tk(1), tk(2), pair(1), 300), v2Log(F2, tk(3), tk(4), pair(2), 950)], counters: { [F2]: 1 } });
  const store = new MemoryStore();
  await up(c, store);
  c.finalized = 1000;
  c.head = 1100;
  c.o.counters = { [F2]: 2 };
  let d: Discovery | undefined;
  for (let i = 0; i < 2; i++) d = await up(c, store, { span: 64, maxRequests: 7 });
  const k = (await lastCursors(store)).get(lc(F2));
  assert.deepEqual([k?.to, k?.hash], [964, null]);
  assert.equal((await searchIndex({ chainId: CHAIN, store }, tk(3))).length, 1);
  // Blocks from 940 up get new hashes, 1000 included; the venue at 950 is not on the new branch, another one at 955 is
  // (the counter and the log count stay equal, so only the rollback can tell the two branches apart).
  c.reorg(940, 'b', [v2Log(F2, tk(5), tk(6), pair(3), 955)]);
  for (let i = 0; i < 6 && !d?.complete; i++) d = await up(c, store, { span: 64, maxRequests: 9 });
  assert.deepEqual(await searchIndex({ chainId: CHAIN, store }, tk(3)), []);
  assert.equal(d?.complete, true);
  assert.equal((await searchIndex({ chainId: CHAIN, store }, tk(5)))[0]?.venues[0]?.block, 955);
  assert.deepEqual([cov(d!, F2)?.toBlock, cov(d!, F2)?.logs], [1000, 2]);
});

// Mutant: index.ts step 5 `await append(c, suspect.flatMap(` -> `await append(c, [].flatMap(` (no suspect rescan) -> the honest run at the same
// target finds a cursor [0, 900] and nothing to walk: F2 keeps 2 of 3 venues and is never complete.
// Mutant: index.ts suspect `&& typeof n === 'number' && k.logs !== n;` -> `&& typeof n === 'number';` -> every counted range is scanned again: the third run
// (count and anchor match) makes getLogs requests.
test('[vector] a node answered short at a target, an honest node at the same target: the range is scanned again; a count that matches is not', async () => {
  const logs = [v2Log(F2, tk(1), tk(2), pair(1), 100), v2Log(F2, tk(3), tk(4), pair(2), 500), v2Log(F2, tk(5), tk(6), pair(3), 800)];
  const c = chain({ logs, counters: { [F2]: 3 } });
  const store = new MemoryStore();
  // Block 500 is silently dropped from the answers of the first run.
  c.o.answer = (_lo, _hi, out) => out.filter((l) => (l as { blockNumber: string }).blockNumber !== '0x1f4');
  const d1 = await up(c, store);
  assert.deepEqual([cov(d1, F2)?.logs, cov(d1, F2)?.complete, d1.complete], [2, false, false]);
  assert.deepEqual(await searchIndex({ chainId: CHAIN, store }, tk(3)), []);
  // The same target, an honest node.
  delete c.o.answer;
  const d2 = await up(c, store);
  assert.deepEqual([cov(d2, F2)?.logs, cov(d2, F2)?.complete, d2.complete], [3, true, true]);
  assert.equal((await searchIndex({ chainId: CHAIN, store }, tk(3))).length, 1);
  assert.equal(d2.target?.target, 900);
  // Counts and anchor match now: a third run at the same target reads no log.
  const n = c.count('eth_getLogs');
  const d3 = await up(c, store);
  assert.equal(c.count('eth_getLogs'), n);
  assert.equal(d3.complete, true);
});

// The Hub cursor this capped run leaves at 1000 still carries its anchor, which alone keeps it incomplete: dropping the Hub guard of discovery
// does not turn this test red. The guard is isolated in review round 4 below (a Hub cursor checked at 1000 under the RunOp of 900).
test('[vector] a run stopped after the Hub scan, before its RunOp: a Factory_ log newer than the RunOp makes the index not complete', async () => {
  const c = chain({ logs: [v2Log(F2, tk(1), tk(2), pair(1), 300)], counters: { [F2]: 1 } });
  const store = new MemoryStore();
  assert.equal((await up(c, store)).complete, true);
  // The Hub re-lists F2 with the same kind: the count of factories stays 2 and the F2 cursor is still whole to 900.
  c.logs.push(factoryLog(HUB, F2, 0, 950, 0, 1));
  c.finalized = 1000;
  c.head = 1100;
  // blockNumber, finalized, the target, the tip, getCode, one getLogs for the Hub: no request left for the Hub's reads and the RunOp.
  const d = await up(c, store, { maxRequests: 5 });
  assert.equal(d.run?.stopped, 'requests');
  const k = await lastCursors(store);
  assert.deepEqual([k.get(lc(HUB))?.to, k.get(lc(F2))?.to], [1000, 900]);
  assert.equal(d.factories.match, true);
  assert.equal(cov(d, HUB)?.complete, false);
  assert.equal(d.complete, false);
  assert.equal((await indexStatus({ chainId: CHAIN, store })).complete, false);
  // The next run finishes: the RunOp is of block 1000 and the index is complete again.
  assert.equal((await up(c, store)).complete, true);
});

// Mutant: index.ts discovery `k!.kind === kind && ` -> `` -> a cursor stored under kind 0 passes for a factory the Hub lists as kind 1.
test('[vector] a cursor of another kind than the Hub lists the factory under is not complete', async () => {
  const c = chain({ logs: [v2Log(F2, tk(1), tk(2), pair(1), 300)], counters: { [F2]: 1 } });
  const store = new MemoryStore();
  assert.equal((await up(c, store)).complete, true);
  // The Hub's Factory_ for F2 at block 800 (below the target) says kind 1: the stored F2 cursor is of kind 0.
  await store.append(CHAIN, [{ o: 'f', source: HUB, factory: F2, kind: 1, mode: 0, block: 800, logIndex: 0 }]);
  const s = await indexStatus({ chainId: CHAIN, store });
  assert.equal(cov(s, F2)?.kind, 1);
  assert.equal(cov(s, F2)?.complete, false);
  assert.equal(s.complete, false);
});

// Mutant: index.ts step 5 `!was.has(lc(k.source)) &&` dropped from `suspect` -> a node that keeps answering short is scanned
// again from block 0 on every run: the third run (same target) makes getLogs requests, the fourth asks below the old tip.
// Mutant: index.ts the `c.errors.push(`inconsistent source ...`)` removed -> a source that never matches is not named in run.errors.
// Mutant: index.ts `runOp.rescanned = [...suspect..., ...carried]` -> `[...suspect...]` (not carried) -> the mark is lost one run later and the range is scanned a second time.
test('[vector] a node that keeps answering short: the range is scanned again once, then the source is reported inconsistent and never scanned again', async () => {
  const logs = [v2Log(F2, tk(1), tk(2), pair(1), 100), v2Log(F2, tk(3), tk(4), pair(2), 500), v2Log(F2, tk(5), tk(6), pair(3), 800)];
  const c = chain({ logs, counters: { [F2]: 3 } });
  const store = new MemoryStore();
  c.o.answer = (_lo, _hi, out) => out.filter((l) => (l as { blockNumber: string }).blockNumber !== '0x1f4'); // block 500 is never answered
  let asked: number[] = [];
  const rpc = via(c, (method, params) => { if (method === 'eth_getLogs') asked.push(Number.parseInt((params[0] as { fromBlock: string }).fromBlock, 16)); });
  const run = async () => { asked = []; return updateIndex({ chainId: CHAIN, rpc, store, hub: HUB }); };
  const inconsistent = (d: Discovery) => (d.run?.errors ?? []).filter((e) => e.startsWith('inconsistent source'));
  // Run 1: a first scan has nothing to compare with: short, not complete, no error yet.
  const d1 = await run();
  assert.deepEqual([cov(d1, F2)?.logs, cov(d1, F2)?.complete, d1.complete, inconsistent(d1).length], [2, false, false, 0]);
  // Run 2: the range is scanned anew once (from block 0), still short: named, not complete.
  const d2 = await run();
  assert.equal(Math.min(...asked), 0);
  assert.deepEqual([cov(d2, F2)?.logs, cov(d2, F2)?.complete, d2.complete, inconsistent(d2).length], [2, false, false, 1]);
  assert.match(inconsistent(d2)[0]!, new RegExp(`${lc(F2)}: 2 creation logs from block 0 to 900 but its counter reads 3 at block 900`, 'i'));
  // Runs 3 and 4: the same target reads no log at all, and the source is named again.
  for (const n of [3, 4]) {
    const d = await run();
    assert.equal(asked.length, 0, `run ${n} asked ${asked}`);
    assert.deepEqual([cov(d, F2)?.logs, cov(d, F2)?.complete, d.complete, inconsistent(d).length], [2, false, false, 1], `run ${n}`);
  }
  // Run 5: the target moves up: only the new blocks are read (never block 0 again), the mark is still there.
  c.finalized = 1000;
  c.head = 1100;
  const d5 = await run();
  assert.ok(asked.length > 0 && Math.min(...asked) >= 901, `run 5 asked ${asked}`);
  assert.deepEqual([d5.target?.target, cov(d5, F2)?.toBlock, cov(d5, F2)?.logs, cov(d5, F2)?.complete, inconsistent(d5).length], [1000, 1000, 2, false, 1]);
  assert.deepEqual((await store.load(CHAIN)).filter((x) => x.o === 'r').map((x) => (x as { rescanned?: string[] }).rescanned), [[], [lc(F2)], [lc(F2)], [lc(F2)], [lc(F2)]]);
});

// Mutant: index.ts discovery `valid && k!.hash !== null && !k!.anchor` -> `valid && !k!.anchor`: with a factory that has no
// counter (a V3 one), a venue between two tokens already read, and the Hub's own count matching, nothing else says the snapshot is unverified:
// the run and indexStatus say complete: true over a venue read on the branch that went away.
test('[vector] the target\'s hash moves while a counterless factory\'s logs are read: neither the run nor indexStatus says complete until a run recovers', async () => {
  const c = chain({ logs: [v3Log(F3, tk(1), tk(2), pair(1), 300)], counters: { [F2]: 0 } });
  const store = new MemoryStore();
  assert.equal((await up(c, store)).complete, true);
  c.finalized = 1000;
  c.head = 1100;
  const ghost = v3Log(F3, tk(1), tk(2), pair(9), 950);
  let flipped = false;
  // The node answers the scan from branch b (block 940 up, with one more F3 venue between the same two tokens), then goes back to branch a.
  const rpc = via(c, (method) => { if (method === 'eth_getLogs' && !flipped) { flipped = true; c.reorg(940, 'b', [ghost]); } });
  const d1 = await updateIndex({ chainId: CHAIN, rpc, store, hub: HUB });
  assert.match(d1.run!.errors.join('\n'), /block 1000: hash .* after the scan/);
  // Nothing a count can contradict: F3 has no counter, F2's 0 matches, the Hub's two Factory_ logs are all it lists, the tokens are read. Only the missing hash says it.
  assert.deepEqual([cov(d1, F3)?.logs, cov(d1, F3)?.counter, cov(d1, F2)?.logs, cov(d1, F2)?.counter, cov(d1, HUB)?.logs], [2, null, 0, 0, 2]);
  assert.equal(d1.complete, false);
  assert.equal(cov(d1, F3)?.complete, false);
  assert.equal((await indexStatus({ chainId: CHAIN, store })).complete, false);
  c.reorg(940, 'a', []);
  const d2 = await updateIndex({ chainId: CHAIN, rpc, store, hub: HUB });
  assert.deepEqual([d2.run?.errors, cov(d2, F3)?.logs, d2.complete], [[], 1, true]);
  assert.deepEqual((await searchIndex({ chainId: CHAIN, store }, tk(1))).flatMap((m) => m.venues.map((v) => lc(v.venue))), [lc(pair(1))]);
  assert.equal((await indexStatus({ chainId: CHAIN, store })).complete, true);
});

// ---- Review round 3 (CodeRabbit, 2026-12-01) ----

// Mutant: inParallel without the NaN guard -> Math.max(1, NaN) is NaN, zero workers, a fresh factory never gets its first scan.
test('[range] concurrency NaN falls back to the default: a fresh factory is still scanned', async () => {
  const c = chain({ logs: [v2Log(F2, tk(1), tk(2), pair(1), 300)], counters: { [F2]: 1 } });
  const d = await up(c, new MemoryStore(), { concurrency: NaN });
  assert.deepEqual([d.run?.errors, d.run?.stopped, cov(d, F2)?.logs, cov(d, F2)?.complete, d.complete], [[], null, inFake(c, F2, 0, 900), true, true]);
});

// Mutant: recentFloor without the shared promise (each caller samples) -> two sources found large at once ask the sample block twice.
test('[vector] two sources found large while walking down in parallel share one recent-window sample', async () => {
  const logs = [...Array.from({ length: 3 }, (_, i) => v2Log(F2, tk(1), tk(2), pair(10 + i), 800 + i)), ...Array.from({ length: 3 }, (_, i) => v3Log(F3, tk(3), tk(4), pair(20 + i), 800 + i))];
  const c = chain({ logs, counters: {} });
  const before = c.calls.length;
  const d = await up(c, new MemoryStore(), { smallMax: 2, concurrency: 2, span: 1000 });
  const sample = c.calls.slice(before).filter((x) => x.method === 'eth_getBlockByNumber' && x.params[0] === `0x${(900 - Math.min(100_000, 900)).toString(16)}`);
  assert.equal(d.run?.stopped, null);
  assert.equal(sample.length, 1, 'one sample block request');
});


// ---- Review round 4 (CodeRabbit, 2026-12-01) ----

// Mutant: index.ts discovery `confirmations: r.confirmations ?? 0` -> `confirmations: 0` -> indexStatus says 0 for a run configured with 64.
// Mutant: index.ts runOp without `confirmations: t.confirmations,` -> the stored record has no count: indexStatus says unknown.
test('[vector] indexStatus reports the target a fallback run stored as that run reported it: the configured confirmations, known', async () => {
  const c = chain({ finalized: null, logs: [v2Log(F2, tk(1), tk(2), pair(1), 300)], counters: { [F2]: 1 } });
  const store = new MemoryStore();
  const d = await up(c, store, { confirmations: 64 });
  assert.deepEqual([d.target?.by, d.target?.target, d.target?.confirmations, d.target?.confirmationsKnown, d.complete], ['head-confirmations', 936, 64, true, true]);
  assert.deepEqual((await indexStatus({ chainId: CHAIN, store })).target, d.target);
});

// Mutant: index.ts discovery `confirmationsKnown: r.confirmations !== undefined` -> `confirmationsKnown: true` -> a record without the count reads as 0 confirmations, known.
test('[vector] a stored run record without its confirmation count reports it unknown, not as zero confirmations', async () => {
  const store = new MemoryStore();
  const old = { o: 'r', hub: HUB, head: 1000, target: 936, hash: `0x${'ab'.repeat(32)}`, by: 'head-confirmations', factoryCount: 0, v4PoolManager: ZERO, bridges: [], counters: {}, failed: [] } as const;
  await store.append(CHAIN, [old as unknown as IndexOp]);
  const t = (await indexStatus({ chainId: CHAIN, store })).target;
  assert.deepEqual([t?.target, t?.by, t?.confirmations, t?.confirmationsKnown, t?.unindexedTail], [936, 'head-confirmations', 0, false, 64]);
});

// Mutant: index.ts discovery target `confirmations: r.confirmations ?? 0` -> `confirmations: t.confirmations`, or `head: r.head` -> `head: t.head`
// -> a run that resolves the stored finalized block under a newer head and with another count, and stops before its RunOp, reports its own
// head, tail or count, not the stored ones.
test('[vector] a run stopped before its RunOp reports the stored head and confirmation count, as indexStatus does', async () => {
  const store = new MemoryStore();
  const first = await up(chain({ logs: [v2Log(F2, tk(1), tk(2), pair(1), 300)], counters: { [F2]: 1 } }), store, { confirmations: 32 });
  assert.deepEqual([first.target?.by, first.target?.confirmations, first.complete], ['finalized', 32, true]);
  let stoppedBefore = 0;
  for (let k = 1; k <= 6; k++) {
    const d = await up(chain({ head: 1100, logs: [v2Log(F2, tk(1), tk(2), pair(1), 300)], counters: { [F2]: 1 } }), store, { confirmations: 64, maxRequests: k });
    const s = (await indexStatus({ chainId: CHAIN, store })).target;
    if (s?.confirmations !== 32) break;
    assert.deepEqual([d.target?.head, d.target?.unindexedTail, d.target?.confirmations, d.target?.confirmationsKnown], [1000, 100, 32, true], `cap ${k}`);
    assert.deepEqual(d.target, s, `cap ${k}`);
    if (d.target?.target === 900) stoppedBefore++;
  }
  assert.ok(stoppedBefore > 0, 'some capped run resolved the stored block and stopped before its RunOp');
});

// Mutant: index.ts step 7 without `if (e instanceof PartialStop) await storeTexts(...)` -> the first half of the lot, read before the stop, is
// not stored: the run keeps no text and the next run asks all four tokens again.
test('[vector] a run stopped in the second half of a bisected text lot keeps the tokens of the first half; the next run reads only the rest', async () => {
  const c = chain({ logs: [v2Log(F2, tk(1), tk(2), pair(1), 300), v2Log(F2, tk(3), tk(4), pair(2), 301)], counters: { [F2]: 2 },
    tokens: Object.fromEntries([1, 2, 3, 4].map((i) => [tk(i), { symbol: { string: `T${i}` }, name: { string: `Token ${i}` } }])) });
  const subcalls = (params: unknown[]) => (decodeFunctionData({ abi: MC_ABI, data: (params[0] as { data: Hex }).data }).args[0] as readonly unknown[]).length;
  // A node that refuses more than four subcalls per eth_call: the text lot of 8 is split in two halves of 4 (two tokens each).
  const textLots: number[] = [];
  const rpc = via(c, (method, params) => {
    if (method !== 'eth_call') return;
    const n = subcalls(params);
    if (n > 4) throw new Error('HTTP 413');
    const first = (decodeFunctionData({ abi: MC_ABI, data: (params[0] as { data: Hex }).data }).args[0] as readonly { callData: Hex }[])[0];
    if (first.callData === '0x95d89b41') textLots.push(n);
  });
  const full = await updateIndex({ chainId: CHAIN, rpc, store: new MemoryStore(), hub: HUB });
  assert.deepEqual([full.tokens.symbolRead, full.complete], [4, true]);
  const store = new MemoryStore();
  textLots.length = 0;
  const cut = await updateIndex({ chainId: CHAIN, rpc, store, hub: HUB, maxRequests: full.run!.requests - 1 });
  assert.equal(cut.run?.stopped, 'requests');
  assert.deepEqual(cut.tokens, { known: 4, symbolRead: 2, symbolFailed: 0, unread: 2 });
  assert.deepEqual((await searchIndex({ chainId: CHAIN, store }, 'T1')).map((m) => m.status), ['READ']);
  textLots.length = 0;
  const rest = await updateIndex({ chainId: CHAIN, rpc, store, hub: HUB });
  assert.deepEqual(textLots, [4], 'only the two tokens left are read');
  assert.deepEqual([rest.tokens.symbolRead, rest.tokens.unread, rest.complete], [4, 0, true]);
});

// Mutant: symbols.ts aggregate `typeof block === 'number' ? toHex(block) : { blockHash: ... }` -> `toHex(typeof block === 'number' ? block : block.number)`
// -> the texts are read by number on the new branch: NEW0..NEW9 are stored READ under the snapshot of the replaced block.
// Mutant: symbols.ts callMany without the pinned probe -> every subcall is split down to three tries (79 eth_calls) and each token is
// stored as a transport failure.
test('[vector] confirmations 0, the target reorged between the hash check and the text reads: nothing of the new branch is stored, the step stops within a bounded number of calls, the next run reads the new branch', async () => {
  const N = 10;
  const logs = Array.from({ length: N / 2 }, (_, i) => v2Log(F2, tk(2 * i), tk(2 * i + 1), pair(i), 300 + i));
  const texts = (s: string) => Object.fromEntries(Array.from({ length: N }, (_, i) => [tk(i), { symbol: { string: `${s}${i}` } }]));
  const c = chain({ finalized: null, logs, counters: { [F2]: N / 2 }, tokens: texts('OLD') });
  const store = new MemoryStore();
  let at = -1;
  // At the first symbol() read (after the post-scan hash check), blocks from 990 up are replaced and every token's symbol changes.
  const rpc = via(c, (method, params) => {
    if (at < 0 && method === 'eth_call' && JSON.stringify(params).includes('95d89b41')) { at = c.count('eth_call'); c.reorg(990, 'b', []); c.o.tokens = texts('NEW'); }
  });
  const d = await updateIndex({ chainId: CHAIN, rpc, store, hub: HUB, confirmations: 0 });
  assert.ok(at >= 0, 'the text step ran');
  assert.ok(d.run?.errors.some((e) => /block 1000 0x[0-9a-f]{64} not served by hash/.test(e)), String(d.run?.errors));
  assert.deepEqual([d.tokens, d.complete], [{ known: N, symbolRead: 0, symbolFailed: 0, unread: N }, false]);
  assert.equal((await store.load(CHAIN)).filter((o) => o.o === 'k').length, 0);
  // 20 subcalls: lots of 20, 10, 5, 3 and 2 fail, the first single call is tried three times, then one probe: 9 eth_calls.
  assert.equal(c.count('eth_call') - at, 9);
  assert.deepEqual(await searchIndex({ chainId: CHAIN, store }, 'new0'), []);
  const d2 = await updateIndex({ chainId: CHAIN, rpc, store, hub: HUB, confirmations: 0 });
  assert.deepEqual([d2.tokens.symbolRead, d2.complete, d2.target?.hash], [N, true, c.hashOf(1000)]);
  assert.deepEqual((await searchIndex({ chainId: CHAIN, store }, 'new0')).map((m) => [m.symbol, m.readAtBlock]), [['NEW0', 1000]]);
});

// Mutant: symbols.ts callMany without the pinned probe -> on a node that takes no blockHash every subcall is split down to three tries
// and each token is stored as a transport failure (the run reports no reason of its own).
test('[vector] a node that takes no EIP-1898 blockHash: the text step stops within a bounded number of calls, stores nothing and says why; never complete', async () => {
  const logs = [v2Log(F2, tk(1), tk(2), pair(1), 300), v2Log(F2, tk(3), tk(4), pair(2), 400)];
  const c = chain({ logs, counters: { [F2]: 2 }, noBlockHash: true, tokens: { [tk(1)]: { symbol: { string: 'ONE' } } } });
  const store = new MemoryStore();
  for (let run = 1; run <= 2; run++) {
    const calls = c.count('eth_call');
    const d = await up(c, store);
    assert.ok(d.run?.errors.some((e) => /not served by hash \(a reorg, or no EIP-1898 blockHash\)/.test(e)), String(d.run?.errors));
    assert.deepEqual([d.tokens, d.complete], [{ known: 4, symbolRead: 0, symbolFailed: 0, unread: 4 }, false]);
    // The Hub's reads by number, then 8 subcalls: lots of 8, 4 and 2 fail, one call three times, one probe.
    assert.equal(c.count('eth_call') - calls, 1 + 7, `run ${run}`);
  }
  assert.equal((await store.load(CHAIN)).filter((o) => o.o === 'k').length, 0);
});

const fromOf = (params: unknown[]) => parseInt((params[0] as { fromBlock: string }).fromBlock, 16);

// Mutant: index.ts step 1 `if (cur.anchor) {` -> `if (false) {` (the older rules for every cursor) -> the Hub's hashless tip is above the
// last RunOp's target, so it is rolled back 64 blocks on every run and block 965 is read again and again.
// Mutant: index.ts walk up `|| !!cur(s)?.large, anchor))` -> `|| !!cur(s)?.large))` -> the Hub's partial range is written without an anchor: the same.
// Mutant: index.ts step 1 `!tips.has(cur.anchor.block)) tips.set(cur.anchor.block, null);` -> `false) tips.set(0, null);` -> the anchor's block is never
// read, no anchor ever holds: the same.
test('[vector] a Hub walk stopped before its RunOp leaves an anchored tip: the next capped runs go on from it, no Hub range is read twice', async () => {
  const c = chain({ logs: [v2Log(F2, tk(1), tk(2), pair(1), 300)], counters: { [F2]: 1 } });
  const store = new MemoryStore();
  assert.equal((await up(c, store)).complete, true);
  c.finalized = 1200;
  c.head = 1300;
  // 6 requests: the head and 'finalized', the tip and anchor blocks, getCode, then one Hub getLogs of 64 blocks (two in the first run,
  // which has no anchor to read yet). The RunOp is written only once the Hub reaches the target.
  const hubFrom: number[] = [], tips: (number | undefined)[] = [];
  for (let i = 0; i < 5; i++) {
    const n = c.calls.length;
    await up(c, store, { span: 64, maxRequests: 6 });
    hubFrom.push(...c.calls.slice(n).filter((x) => x.method === 'eth_getLogs' && getLogsOf(x.params).includes(lc(HUB))).map((x) => fromOf(x.params)));
    tips.push((await lastCursors(store)).get(lc(HUB))?.to);
  }
  assert.deepEqual(hubFrom, [901, 965, 1029, 1093, 1157]);
  assert.deepEqual(tips, [1028, 1092, 1156, 1200, 1200]);
  const d = await up(c, store, { span: 64 });
  assert.deepEqual([d.complete, cov(d, HUB)?.toBlock, cov(d, F2)?.toBlock], [true, 1200, 1200]);
});

/** A store one complete run built at target 900, and a chain whose next target (1000) adds a venue on F2 at 950 whose tokens already have text. */
async function grown(hook?: (c: FakeChain) => void) {
  const c = chain({ logs: [v2Log(F2, tk(1), tk(2), pair(1), 300)], counters: { [F2]: 1 }, tokens: { [tk(1)]: { symbol: { string: 'AAA' } } } });
  const store = new MemoryStore();
  assert.equal((await up(c, store)).complete, true);
  c.finalized = 1000;
  c.head = 1100;
  c.logs.push(v2Log(F2, tk(1), tk(2), pair(2), 950));
  c.o.counters = { [F2]: 2 };
  let fired = false;
  const rpc = via(c, (method) => { if (hook && !fired && method === 'eth_getLogs') { fired = true; hook(c); } });
  return { c, store, rpc };
}
/** The request cap at which the run stops right after its last eth_getLogs, before the post-scan hash check: measured on a twin. */
async function capBeforeCheck(hook?: (c: FakeChain) => void, make: typeof grown = grown): Promise<number> {
  const g = await make(hook);
  const n = g.c.calls.length;
  await updateIndex({ chainId: CHAIN, rpc: g.rpc, store: g.store, hub: HUB });
  const calls = g.c.calls.slice(n);
  const last = calls.map((x) => x.method).lastIndexOf('eth_getLogs');
  assert.deepEqual([calls[last + 1]?.method, calls[last + 1]?.params[0]], ['eth_getBlockByNumber', '0x3e8'], 'the request after the last getLogs is the post-scan check of block 1000');
  return last + 1;
}

// Mutant: index.ts discovery `k!.hash !== null && !k!.anchor && k!.kind === kind` -> `k!.hash !== null && k!.kind === kind` -> the run stopped
// before its post-scan check, and indexStatus after it, say complete for logs no hash has confirmed.
// Mutant: index.ts step 1 `if (cur.to === cur.anchor.block) fix.push(cursorOp(` -> `if (false) fix.push(cursorOp(` -> the next run, stopped
// right after its tip check, leaves the checked range anchored: indexStatus is not complete although nothing is left to check.
// Mutant: index.ts post-scan filter `k.anchor && k.to === t.target && k.anchor.block === t.target` -> `false`
// -> an uncapped run never clears its own anchors and never reports complete (this test's last run, and most others).
test('[vector] a run stopped after its last getLogs, before the post-scan hash check: neither it nor indexStatus says complete; the next run checks the hash and reads nothing again', async () => {
  const cap = await capBeforeCheck();
  const { c, store, rpc } = await grown();
  const d = await updateIndex({ chainId: CHAIN, rpc, store, hub: HUB, maxRequests: cap });
  assert.deepEqual([d.run?.stopped, d.complete, d.tokens.unread, cov(d, F2)?.toBlock, cov(d, F2)?.logs], ['requests', false, 0, 1000, 2]);
  assert.equal((await indexStatus({ chainId: CHAIN, store })).complete, false);
  // Next run, cut right after its tip check (the head, 'finalized', block 1000): the range is checked, nothing is read again.
  const n = c.calls.length;
  await updateIndex({ chainId: CHAIN, rpc, store, hub: HUB, maxRequests: 3 });
  assert.equal((await indexStatus({ chainId: CHAIN, store })).complete, true);
  const d3 = await updateIndex({ chainId: CHAIN, rpc, store, hub: HUB });
  assert.deepEqual([d3.complete, d3.run?.stopped, c.calls.slice(n).filter((x) => x.method === 'eth_getLogs').length], [true, null, 0]);
});

// Mutant: index.ts step 1 `if (tips.get(cur.anchor.block) === lc(cur.anchor.hash)) {` -> `if (true) {` -> the range read on the replaced
// branch is kept as checked: the venue at 950 stays searchable and the one at 955 is never read.
test('[vector] a run stopped before its post-scan hash check, then the target reorged: the next run rolls the anchored range back and reads the new branch', async () => {
  const { c, store, rpc } = await grown();
  await updateIndex({ chainId: CHAIN, rpc, store, hub: HUB, maxRequests: await capBeforeCheck() });
  c.reorg(940, 'b', [v2Log(F2, tk(3), tk(4), pair(3), 955)]);
  const d = await updateIndex({ chainId: CHAIN, rpc, store, hub: HUB });
  assert.deepEqual([d.complete, d.target?.hash, cov(d, F2)?.logs], [true, c.hashOf(1000), 2]);
  assert.deepEqual(await searchIndex({ chainId: CHAIN, store }, tk(2)).then((m) => m[0]?.venues.map((v) => v.block)), [300]);
  assert.deepEqual(await searchIndex({ chainId: CHAIN, store }, tk(3)).then((m) => m[0]?.venues.map((v) => v.block)), [955]);
});

/** A FileStore in the format written before cursors had an anchor: one complete run at target 1000 (no `anchor` key anywhere) as an array line,
 *  then F2's cursor as a single-object line, cut back to a tip at 964 without a hash (a run that stopped below its target). */
async function oldFormat(dir: string) {
  const c = chain({ finalized: 1000, head: 1100, logs: [v2Log(F2, tk(1), tk(2), pair(1), 300), v2Log(F2, tk(3), tk(4), pair(2), 980)], counters: { [F2]: 2 } });
  const built = new MemoryStore();
  assert.equal((await up(c, built)).complete, true);
  const ops = (await built.load(CHAIN)).map((op) => { if (op.o !== 'c') return op; const { anchor: _a, ...old } = op; return old; });
  assert.ok(ops.some((op) => op.o === 'r' && op.target === 1000) && !JSON.stringify(ops).includes('anchor'));
  const tip = { o: 'c', source: F2, kind: 0, from: 0, to: 964, hash: null, large: false };
  await writeFile(join(dir, `${CHAIN}.jsonl`), `${JSON.stringify(ops)}\n${JSON.stringify(tip)}\n`);
  return c;
}

// Mutant: index.ts step 1 `if (await anchoredByRun(cur)) continue;` -> removed -> the old record's tip 964 is rolled back to 900 and F2
// walks [901, 1000] again.
// Mutant: index.ts anchoredByRun `=== lc(prev.hash)` -> `|| true` -> after the reorg of block 1000 the old tip is still taken as anchored:
// F2 walks from 965, the venue at 955 on the new branch is never read.
test('[vector] a FileStore written before anchors (array and single-object lines, a hashless tip below the RunOp target): the older rules still apply', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'bp-old-'));
  try {
    const f2From = (c: FakeChain, n: number) => c.calls.slice(n).filter((x) => x.method === 'eth_getLogs' && getLogsOf(x.params).includes(lc(F2))).map((x) => fromOf(x.params));
    // The RunOp's target still has its hash: the walk goes on from the tip.
    let c = await oldFormat(dir);
    let n = c.calls.length;
    let d = await up(c, new FileStore(dir));
    assert.deepEqual([d.complete, f2From(c, n)[0], cov(d, F2)?.logs], [true, 965, 2]);
    // The RunOp's target was replaced (blocks from 940 up, 980's venue gone, one at 955): the tip is rolled back 64 blocks.
    c = await oldFormat(dir);
    c.reorg(940, 'b', [v2Log(F2, tk(5), tk(6), pair(3), 955)]);
    n = c.calls.length;
    d = await up(c, new FileStore(dir));
    assert.deepEqual([d.complete, f2From(c, n)[0], cov(d, F2)?.logs], [true, 901, 2]);
    assert.deepEqual((await searchIndex({ chainId: CHAIN, store: new FileStore(dir) }, tk(5)))[0]?.venues.map((v) => v.block), [955]);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

/** grown(), and a V3 factory F4 the Hub first lists at block 980: the run walks F4 down from the target. */
async function grownF4(hook?: (c: FakeChain) => void) {
  const g = await grown(hook);
  g.c.logs.push(factoryLog(HUB, F4, 1, 980));
  g.c.o.factoryCount = 3;
  return g;
}

// Mutant: index.ts walk down `cursorOp(s, lo, hiEdge, hash, isL, anchor)` -> `cursorOp(s, lo, hiEdge, hash, isL)` -> F4's range, walked down to
// the target and ending at its hash, passes for checked: the run stopped before its post-scan check, and indexStatus after it, say F4 complete.
test('[vector] a factory walked down to the target in a run stopped before the post-scan hash check is not complete until the next run checks the hash', async () => {
  const cap = await capBeforeCheck(undefined, grownF4);
  const { c, store, rpc } = await grownF4();
  const n0 = c.calls.length;
  const d = await updateIndex({ chainId: CHAIN, rpc, store, hub: HUB, maxRequests: cap });
  const logs = c.calls.slice(n0).filter((x) => x.method === 'eth_getLogs');
  assert.deepEqual([d.run?.stopped, getLogsOf(logs.at(-1)!.params), cov(d, F4)?.fromBlock, cov(d, F4)?.toBlock, cov(d, F4)?.complete], ['requests', [lc(F4)], 0, 1000, false]);
  assert.equal(cov(await indexStatus({ chainId: CHAIN, store }), F4)?.complete, false);
  const n = c.calls.length;
  const d3 = await updateIndex({ chainId: CHAIN, rpc, store, hub: HUB });
  assert.deepEqual([d3.complete, cov(d3, F4)?.complete, c.calls.slice(n).filter((x) => x.method === 'eth_getLogs').length], [true, true, 0]);
});

// ---- Review round 4 (CodeRabbit, PR #32) ----

// Mutant: index.ts step 5 `carried` keeps a mark only while `missed(k)` or the range is not whole (the mark goes whenever the last run
// measured no counter) -> a run whose counter read reverts drops the mark one run later: that run does not name the source, and the run
// after it scans the range from block 0 a second time.
// Mutant: `carried` keeps every mark (`!matched(k)` dropped) -> a counter that matches the whole range again never lifts it (run 7 still marked).
test('[vector] a run whose counter read does not answer a number keeps the inconsistent-source mark: no second scan from block 0', async () => {
  const logs = [v2Log(F2, tk(1), tk(2), pair(1), 100), v2Log(F2, tk(3), tk(4), pair(2), 500), v2Log(F2, tk(5), tk(6), pair(3), 800)];
  const c = chain({ logs, counters: { [F2]: 3 } });
  const store = new MemoryStore();
  c.o.answer = (_lo, _hi, out) => out.filter((l) => (l as { blockNumber: string }).blockNumber !== '0x1f4'); // block 500 is never answered
  let asked: number[] = [];
  const rpc = via(c, (method, params) => { if (method === 'eth_getLogs') asked.push(Number.parseInt((params[0] as { fromBlock: string }).fromBlock, 16)); });
  const run = async () => { asked = []; return updateIndex({ chainId: CHAIN, rpc, store, hub: HUB }); };
  const inconsistent = (d: Discovery) => (d.run?.errors ?? []).filter((e) => e.startsWith('inconsistent source')).length;
  const marks = async () => (await store.load(CHAIN)).filter((x) => x.o === 'r').map((x) => (x as { rescanned?: string[] }).rescanned);
  await run();
  const d2 = await run();
  assert.deepEqual([Math.min(...asked), inconsistent(d2)], [0, 1], 'run 2 scans anew once and names the source');
  // Run 3: the counter reverts (no number measured): nothing says the count matches now.
  c.o.counters = { [F2]: 'revert' };
  const d3 = await run();
  assert.deepEqual([asked.length, cov(d3, F2)?.counter, cov(d3, F2)?.complete], [0, null, false]);
  // Run 4: the counter answers 3 again: the source is still marked, and named.
  c.o.counters = { [F2]: 3 };
  const d4 = await run();
  assert.deepEqual([asked.length, inconsistent(d4), cov(d4, F2)?.logs], [0, 1, 2], `run 4 asked ${asked}`);
  // Run 5: no second scan from block 0.
  const d5 = await run();
  assert.deepEqual([asked.length, inconsistent(d5)], [0, 1], `run 5 asked ${asked}`);
  // Runs 6 and 7: a measured counter that matches the whole range (2) lifts the mark, one run after it is read.
  c.o.counters = { [F2]: 2 };
  await run();
  const d7 = await run();
  assert.deepEqual([asked.length, inconsistent(d7), cov(d7, F2)?.complete], [0, 0, true]);
  assert.deepEqual(await marks(), [[], [lc(F2)], [lc(F2)], [lc(F2)], [lc(F2)], [lc(F2)], []]);
});

/** The last stored RunOp's target and hash, and the Hub cursor (to, hash, anchor): the state a capped run left. */
async function hubState(store: IndexStore) {
  const ops = await store.load(CHAIN);
  const r = ops.filter((x) => x.o === 'r').at(-1) as { target: number; hash: string } | undefined;
  const k = (await lastCursors(store)).get(lc(HUB));
  return [r?.target, r?.hash, k?.to, k?.hash, k?.anchor ?? null];
}

// Mutant: index.ts discovery `&& (role !== 'hub' || (k!.to === target && lc(k!.hash!) === lc(r!.hash)))` dropped -> a Hub cursor checked at block
// 1000 (the next run cleared its anchor at the tip check, then stopped before its RunOp) while the stored RunOp is of block 900 says complete.
test('[vector] a Hub cursor checked at a newer block than the stored RunOp (anchor cleared, RunOp not written) is not complete', async () => {
  const c = chain({ logs: [v2Log(F2, tk(1), tk(2), pair(1), 300)], counters: { [F2]: 1 } });
  const store = new MemoryStore();
  assert.equal((await up(c, store)).complete, true);
  c.logs.push(factoryLog(HUB, F2, 0, 950, 0, 1));
  c.finalized = 1000;
  c.head = 1100;
  // As in the test above: the Hub walks to 1000 anchored, no RunOp.
  assert.equal((await up(c, store, { maxRequests: 5 })).run?.stopped, 'requests');
  assert.deepEqual(await hubState(store), [900, c.hashOf(900), 1000, c.hashOf(1000), { block: 1000, hash: c.hashOf(1000) }]);
  // blockNumber, finalized, the tips 900 and 1000 (the anchor's check clears it), getCode: stopped at the Hub's reads, no RunOp.
  const d = await up(c, store, { maxRequests: 5 });
  assert.equal(d.run?.stopped, 'requests');
  assert.deepEqual(await hubState(store), [900, c.hashOf(900), 1000, c.hashOf(1000), null], 'the Hub cursor is checked, the RunOp is still of 900');
  assert.equal(cov(d, HUB)?.complete, false);
  assert.equal(d.complete, false);
  assert.equal((await indexStatus({ chainId: CHAIN, store })).complete, false);
  assert.equal((await up(c, store)).complete, true);
});

// Mutant: index.ts discovery `(k!.to === target && lc(k!.hash!) === lc(r!.hash))` -> `k!.to === target` -> with confirmations 0, a Hub with no
// factory, block 1000 replaced at the same height: indexStatus says complete for the stored hash with the Hub logs of the replacement.
test('[vector] confirmations 0, the target block replaced at the same height: a Hub cursor checked on the new hash is not complete under the old RunOp', async () => {
  const c = new FakeChain({ head: 1000, finalized: null, hub: HUB, factoryCount: 0, logs: [] });
  const store = new MemoryStore();
  const o = { confirmations: 0 };
  const d1 = await up(c, store, o);
  assert.deepEqual([d1.complete, d1.target?.target, d1.target?.hash], [true, 1000, c.hashOf(1000)]);
  const a = c.hashOf(1000);
  c.reorg(990, 'b', []);
  const b = c.hashOf(1000);
  assert.notEqual(a, b);
  // A capped run: the tip check rolls the Hub back to 936, the walk up stores 937..1000 anchored to b; no RunOp.
  assert.equal((await up(c, store, { ...o, maxRequests: 7 })).run?.stopped, 'requests');
  assert.deepEqual(await hubState(store), [1000, a, 1000, b, { block: 1000, hash: b }]);
  // A second capped run clears the anchor at the tip check and stops before its RunOp.
  const d = await up(c, store, { ...o, maxRequests: 5 });
  assert.equal(d.run?.stopped, 'requests');
  assert.deepEqual(await hubState(store), [1000, a, 1000, b, null], 'the Hub cursor is checked on b, the RunOp still says a');
  assert.equal(cov(d, HUB)?.complete, false);
  assert.equal(d.complete, false);
  assert.equal((await indexStatus({ chainId: CHAIN, store })).complete, false);
  const d4 = await up(c, store, o);
  assert.deepEqual([d4.complete, d4.target?.hash], [true, b]);
});

// Mutant: index.ts discovery `(k!.to === target && lc(k!.hash!) === lc(r!.hash))` -> `lc(k!.hash!) === lc(r!.hash)` -> a Hub cursor whose tip
// is another block than the RunOp's, with the RunOp's hash, says complete. Each term of the Hub guard is kept and has its own test.
test('[unit] a Hub cursor that ends above the RunOp target is not complete, whatever hash it carries', async () => {
  const c = chain({ logs: [v2Log(F2, tk(1), tk(2), pair(1), 300)], counters: { [F2]: 1 } });
  const store = new MemoryStore();
  assert.equal((await up(c, store)).complete, true);
  await store.append(CHAIN, [{ o: 'c', source: HUB, kind: HUB_KIND, from: 0, to: 1000, hash: c.hashOf(900), large: false }]);
  const s = await indexStatus({ chainId: CHAIN, store });
  assert.deepEqual([cov(s, HUB)?.toBlock, cov(s, HUB)?.complete, s.complete], [1000, false, false]);
});

// Mutant: index.ts post-scan, the failed hash check rolls back only the ranges at the target (the `stopped` ranges anchored to it are left)
// -> a walk stopped below the target on a log error, on a branch that the check then detects, keeps its anchor: when the first branch comes
// back, the anchor passes and a venue of the other branch stays searchable in a complete index.
// Mutant: that rollback with `keep = k.to` (the anchor dropped, nothing rolled back) -> the next run keeps the range (anchoredByRun) and the venue stays.
test('[vector] the target\'s hash moves during a run whose walks stopped below it: those ranges are rolled back too, no venue of the other branch stays', async () => {
  const c = chain({ logs: [v2Log(F2, tk(1), tk(2), pair(1), 300)], counters: { [F2]: 1 } });
  const store = new MemoryStore();
  assert.equal((await up(c, store)).complete, true);
  c.finalized = 1000;
  c.head = 1100;
  // Branch b from block 950 holds a venue of the counterless F3 at 960; block 980 fails on every try, so every walk stops at 979.
  const ghost = v3Log(F3, tk(5), tk(6), pair(9), 960);
  c.o.failBlocks = new Map([[980, Infinity]]);
  let flipped = false;
  const rpc = via(c, (method) => { if (method === 'eth_getLogs' && !flipped) { flipped = true; c.reorg(950, 'b', [ghost]); } });
  const d2 = await updateIndex({ chainId: CHAIN, rpc, store, hub: HUB });
  assert.match(d2.run!.errors.join('\n'), /block 1000: hash .* after the scan/);
  assert.match(d2.run!.errors.join('\n'), /block 980/);
  // Every walk stopped at 979: rolled back to 979 - 64, no hash and no anchor (the next run checks this run's target instead).
  const k2 = await lastCursors(store);
  for (const s of [HUB, F2, F3]) assert.deepEqual([k2.get(lc(s))?.from, k2.get(lc(s))?.to, k2.get(lc(s))?.hash, k2.get(lc(s))?.anchor], [0, 915, null, undefined], s);
  // Branch a comes back and block 980 answers again.
  c.reorg(950, 'a', []);
  c.o.failBlocks = undefined;
  const d3 = await updateIndex({ chainId: CHAIN, rpc, store, hub: HUB });
  assert.deepEqual(await searchIndex({ chainId: CHAIN, store }, tk(5)), []);
  assert.deepEqual([d3.run?.errors, cov(d3, F3)?.logs, cov(d3, F3)?.toBlock, d3.complete], [[], 0, 1000, true]);
});

// Red on 0fe6f3c: a reading stored before the Unicode rows kept the skeleton keys of the older table (the Cherokee
// symbol keyed as itself), searchIndex compared those stored keys, and a stored READ reading is never read again,
// so neither the Cherokee ticker nor PEPE found the token, before or after an update.
// OLD is main's skeleton('ᏢᎬᏢᎬ') (src/text.ts at 6580614, run with tsx): U+13E2 U+13AC U+13E2 U+13AC.
// Mutant: symbols.ts keysOf `x.kv === SKELETON_VERSION` -> `true` (stored keys always trusted) -> tk(1) not found.
// Mutant: symbols.ts keysOf the re-key from the stored text dropped (stale keys -> null) -> tk(1) not found before the update.
// Mutant: index.ts step 7 `|| keysOf(x) === null` dropped -> the cut name of tk(2) is never read again and not found.
// Mutant: symbols.ts keysOf the cut check dropped -> tk(2) is keyed from its cut name: unread 0, not read again, not found.
// Mutant: index.ts discovery `|| keysOf(x) === null` dropped -> indexStatus counts tk(2) as read: unread 0.
test('[vector] skeleton keys stored under an older table are keyed again, or read again where the text was cut', async () => {
  const OLD = 'ᏢᎬᏢᎬ';
  const long = `${OLD}${'A'.repeat(70)}`;
  const logs = [v2Log(F2, tk(1), tk(2), pair(1), 300)];
  const c = chain({ logs, counters: { [F2]: 1 }, tokens: { [tk(1)]: { symbol: { string: OLD }, name: { string: OLD } }, [tk(2)]: { symbol: { string: 'LONG' }, name: { string: long } } } });
  const fresh = new MemoryStore();
  await up(c, fresh);
  assert.deepEqual((await searchIndex({ chainId: CHAIN, store: fresh }, 'PEPE')).map((m) => m.token), [tk(1)]);
  assert.deepEqual((await searchIndex({ chainId: CHAIN, store: fresh }, `PEPE${'A'.repeat(70)}`)).map((m) => m.token), [tk(2)]);
  // The same index as a FileStore written before the change: no key stamp, keys of the older table.
  const old = (await fresh.load(CHAIN)).map((op) => {
    if (op.o !== 'k') return op;
    const { kv: _kv, ...k } = op as typeof op & { kv?: string };
    return lc(op.token) === lc(tk(1)) ? { ...k, ks: OLD, kn: OLD } : { ...k, kn: long };
  });
  const dir = await mkdtemp(join(tmpdir(), 'bp-keys-'));
  try {
    const store = new FileStore(dir);
    await store.append(CHAIN, old);
    const find = async (q: string) => (await searchIndex({ chainId: CHAIN, store }, q)).map((m) => m.token);
    assert.deepEqual(await find('PEPE'), [tk(1)]);
    assert.deepEqual(await find(OLD), [tk(1)]);
    // tk(2)'s stored name was cut at 64: its keys cannot be derived from it, so it counts as unread and is read once.
    assert.equal((await indexStatus({ chainId: CHAIN, store })).tokens.unread, 1);
    const calls = c.count('eth_call');
    await up(c, store);
    assert.equal(c.count('eth_call') - calls, 2);
    assert.deepEqual(await find(`PEPE${'A'.repeat(70)}`), [tk(2)]);
    assert.deepEqual(await find('PEPE'), [tk(1)]);
    const again = c.count('eth_call');
    await up(c, store);
    assert.equal(c.count('eth_call') - again, 1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

// Mutant: text.ts SKELETON_VERSION a fixed string (not derived from the rows) -> the hash below differs.
// Mutant: text.ts SKELETON_VERSION hashes UTS39_ASCII alone (the hand rows left out) -> the hash below differs.
test('[unit] SKELETON_VERSION is the hash of the table; keys made again from uncut stored text are the keys of the text read', async () => {
  // Imported here, so this file still loads on a src without them (the red run of the test above).
  const { CONFUSABLE, SKELETON_VERSION, skeleton, tokenText } = await import('../../src/text.js');
  // FNV-1a 32 over the JSON of the rows sorted by code point, written here apart from src/text.ts.
  const rows = Object.entries(CONFUSABLE).sort((a, b) => a[0].codePointAt(0)! - b[0].codePointAt(0)!);
  let h = 0x811c9dc5;
  for (const ch of JSON.stringify(rows)) h = Math.imul(h ^ ch.codePointAt(0)!, 0x01000193) >>> 0;
  assert.equal(SKELETON_VERSION, h.toString(16).padStart(8, '0'));
  assert.ok(rows.length > 500, `rows: ${rows.length}`);
  // Every row, invisible and compatibility characters, a surrogate pair, and the cut boundary (64 units).
  const texts = [...Object.keys(CONFUSABLE), 'PE\u200BPE', '\uFF30\uFF25\uFF30\uFF25', ' \u13E2 x ', '\u{1D40F}EPE',
    'A'.repeat(64), `${'A'.repeat(63)}\u{1D40F}`, 'A'.repeat(65)];
  const differ = texts.filter((t) => { const s = tokenText(t); return !s.endsWith('\u2026') && skeleton(s) !== skeleton(t); });
  assert.deepEqual(differ, []);
  assert.ok(tokenText('A'.repeat(65)).endsWith('\u2026'));
});

// Red on aa03955: the generated rows map Cherokee capitals (U+13E2 U+13AC read as P E) but not their small letters
// (U+ABB2 U+AB7C), and skeleton maps before it upper-cases, so a ticker and the same ticker in the other case had two
// skeletons: searchIndex missed the token from a query in the other case, both ways.
// Mutant: text.ts CONFUSABLE without the Cherokee case rows -> the small-letter token is not found by the capital query.
// Mutant: text.ts Cherokee case rows from capital to small only -> U+AB81 (read as r) and its capital U+13B1 keep two skeletons.
test('[vector] a Cherokee ticker and its lower-case form have one skeleton; search finds each from the other', async () => {
  const { skeleton } = await import('../../src/text.js');
  const UP = 'ᏢᎬᏢᎬ', LOW = 'ꮲꭼꮲꭼ';
  assert.equal(LOW.toUpperCase(), UP);
  const logs = [v2Log(F2, tk(1), tk(2), pair(1), 300)];
  const c = chain({ logs, counters: { [F2]: 1 }, tokens: { [tk(1)]: { symbol: { string: UP }, name: { string: 'Up' } }, [tk(2)]: { symbol: { string: LOW }, name: { string: 'Low' } } } });
  const store = new MemoryStore();
  await up(c, store);
  const find = async (q: string) => (await searchIndex({ chainId: CHAIN, store }, q)).map((m) => m.token).sort();
  const both = [tk(1), tk(2)].sort();
  assert.deepEqual([await find(LOW), await find(UP)], [both, both]);
  assert.deepEqual(await find('pepe'), both);
  // Every Cherokee letter, capital (U+13A0-13F5) against its small letter (U+AB70-ABBF, U+13F8-13FD): one skeleton.
  const split: string[] = [];
  for (let cp = 0x13a0; cp <= 0x13f5; cp++) {
    const cap = String.fromCodePoint(cp), small = cap.toLowerCase();
    if (small !== cap && skeleton(small) !== skeleton(cap)) split.push(`U+${cp.toString(16).toUpperCase()}`);
  }
  assert.deepEqual(split, []);
  // The hand rows are unchanged, case-split where the shapes differ: Greek nu reads v, capital Nu reads N.
  assert.deepEqual([skeleton('ν'), skeleton('Ν'), skeleton('в'), skeleton('ІNJ')], ['V', 'N', 'B', 'INJ']);
});

// Red on dc72c1d: Georgian Mtavruli (U+1C90-1CBF) is Mkhedruli written at one height (The Unicode Standard 16.0,
// section 7.7.1), and the generated rows map some letters on one side only (U+10E7 reads y, its Mtavruli U+1CA7 has
// no row; U+1C95 reads 3, its Mkhedruli U+10D5 has none), so a ticker and its other-case form had two skeletons.
// Mutant: text.ts case rows for Cherokee only -> the Mtavruli ticker is not found from the Mkhedruli query.
// Mutant: text.ts case rows for every script -> Greek capital Gamma reads y and Latin capital thorn reads P.
test('[vector] a Georgian Mkhedruli ticker and its Mtavruli form have one skeleton; other scripts keep their split', async () => {
  const { skeleton } = await import('../../src/text.js');
  const LOW = 'ყვ', UP = 'ᲧᲕ';
  assert.equal(LOW.toUpperCase(), UP);
  const logs = [v2Log(F2, tk(1), tk(2), pair(1), 300)];
  const c = chain({ logs, counters: { [F2]: 1 }, tokens: { [tk(1)]: { symbol: { string: UP }, name: { string: 'Up' } }, [tk(2)]: { symbol: { string: LOW }, name: { string: 'Low' } } } });
  const store = new MemoryStore();
  await up(c, store);
  const find = async (q: string) => (await searchIndex({ chainId: CHAIN, store }, q)).map((m) => m.token).sort();
  const both = [tk(1), tk(2)].sort();
  assert.deepEqual([await find(LOW), await find(UP), await find('y3')], [both, both, both]);
  // Every Mkhedruli letter (U+10D0-10FF) against its Mtavruli capital: one skeleton.
  const split: string[] = [];
  for (let cp = 0x10d0; cp <= 0x10ff; cp++) {
    const small = String.fromCodePoint(cp), cap = small.toUpperCase();
    if (cap !== small && skeleton(small) !== skeleton(cap)) split.push(`U+${cp.toString(16).toUpperCase()}`);
  }
  assert.deepEqual(split, []);
  // Where the two cases are drawn differently the table decides each alone: Greek gamma reads y, capital Gamma
  // does not; Latin thorn reads p, capital Thorn does not; U+01BC reads 5 and its small letter U+01BD reads s.
  assert.deepEqual([skeleton('γ'), skeleton('Γ'), skeleton('þ'), skeleton('Þ'), skeleton('Ƽ'), skeleton('ƽ')],
    ['Y', 'Γ', 'P', 'Þ', '5', 'S']);
});
