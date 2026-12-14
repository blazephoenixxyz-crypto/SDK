// Tiers A (eth_simulateV1, EOA sender) and C (plain eth_call, Multicall3 as the actor) of the own
// honeypot instrument. SANS-IO: prepare*() returns exact JSON-RPC requests, decode*() turns the
// responses into the SAME shape as the XRayProbe Result (deep-xray/sim/XRayProbe.sol:96-125), so the
// one measuring function (deep-xray/core/measure.mjs) reads all tiers. No ratio is computed here.
// Port of deep-xray-tiers@1998a4d core/tiers.mjs. Changes: classifyProbe/classifyToken read the reply through
// classifyRpcReply (rpc.ts, decision (c): an HTTP 4xx JSON-RPC error body is that error); tierVerdict is a meet().
import { encodeFunctionData, decodeFunctionResult } from 'viem';
import { QUOTER_ABI, ROUTER_ABI, ERC20_ABI, MC3_ABI, MC3, PROBE } from './abi.js';
import { classifyRpcReply, INVALID_PARAMS } from './rpc.js';
import { meet, type Verdict } from './lattice.js';

export const TIER_ORDER = ['A', 'B', 'C']; // most faithful first
export const KIND_V4 = 4;
const BPS = 10_000n;
/**
 * Every amount the probe chooses (the sale, the wallet transfer, the transfer to the pair) is floored to a multiple of
 * GRID base units: then amount * t / 10,000 is a whole number for every whole-bps tax t, so the tax a token takes,
 * rounded up or down, reads back as exactly t (measure.ts lossBps) and the verdict does not depend on the drawn fraction.
 */
export const GRID = 10_000n;
const onGrid = (v: bigint) => (v / GRID) * GRID;
const UM: any = { BAL_X: 1n, POOL_BUY: 2n, POOL_SELL: 4n, BAL_Y: 8n, SELF: 16n, WETH: 32n }; // XRayProbe.sol:127-132
const hex = (n: any) => '0x' + BigInt(n).toString(16);
const lc = (a: any) => String(a).toLowerCase();

// ---------------------------------------------------------------- tier selection (by a token-independent PROBE)
/**
 * Rungs, most faithful first. A:d4 = simulateV1 with the measured block overrides (prevRandao, feeRecipient,
 * time, gasLimit), A:d2 = simulateV1 without them, B = eth_call + code override, C = plain eth_call.
 * Decision 12: the rung is chosen ONLY by a probe with the rung's request shape and a trivial target
 * (1 wei from the fresh sender to Y). An answer to a token call never moves the rung.
 */
export const LADDER = ['A:d4', 'A:d2', 'B', 'C'];
/** Classes a tier cannot cover by construction (reported next to every result as `uncovered`). */
const UNC_B = ['a6', 'a8', 'b2', 'e1', 'i3'];
export const TIER_UNCOVERED: any = { A: [], B: UNC_B, C: [...UNC_B, 'a1', 'a7'] };
/** Arbitrum Nitro chains with an X-Ray deployment: contracts see the L1 block.number (TIER_LIMITS.A). */
export const NITRO_CHAINS = [42161];
/** On Nitro the later sale's gap does not move block.number: a block-number gate (b2) is not covered at tier A. */
export const nitroUncovered = (sc: any, chainId: number) => (sc.tier === 'A' && NITRO_CHAINS.includes(chainId) ? { ...sc, uncovered: ['b2'] } : sc);
const UNAVAIL: any = { cls: 'unavailable', why: 'provider unavailable' };
/**
 * Probe answer -> ok | reverted | down | unavailable. Rate limit / transport / non-JSON is "provider
 * unavailable" (never a step-down). An executed revert of a 1-wei transfer is a node anomaly: NOT_MEASURED
 * "probe reverted". Any other error, or an answer of the wrong shape, steps down one rung.
 */
export function classifyProbe(tier: any, resp: any) {
  const k = classifyRpcReply(resp);
  if (k.cls === 'unavailable') return { ...UNAVAIL };
  const pe: any = k.cls === 'error' ? { code: k.code, data: k.data, missing: k.tierMissing } : {};
  if (k.cls === 'result' && k.result !== null) {
    const r: any = k.result;
    if (tier === 'A') {
      const c = Array.isArray(r) ? r[0]?.calls?.[0] : undefined;
      if (c?.status === '0x1') return { cls: 'ok' };
      if (c?.status === '0x0') return { cls: 'reverted', why: 'probe reverted' };
      return { cls: 'down', code: null, why: 'probe answer shape' };
    }
    if (typeof r !== 'string') return { cls: 'down', code: null, why: 'probe answer shape' };
    if (tier === 'B') return { cls: 'ok' };
    let rs;
    try { rs = decodeFunctionResult({ abi: MC3_ABI, functionName: 'aggregate3Value', data: r as `0x${string}` }); } catch { rs = null; }
    if (!rs || rs.length !== 1) return { cls: 'down', code: null, why: 'probe answer shape' };
    return rs[0].success ? { cls: 'ok' } : { cls: 'reverted', why: 'probe reverted' };
  }
  // -32601 may carry `data` (JSON-RPC 2.0 §5.1): a missing method is a missing tier before any revert reading.
  // -32602 (invalid params, data null or not) is a refused override, so it steps down like a missing tier.
  if (!pe.missing && pe.code !== INVALID_PARAMS && (pe.code === 3 || pe.data !== undefined)) return { cls: 'reverted', why: 'probe reverted' };
  return { cls: 'down', code: pe.code ?? null, why: `probe error ${pe.code ?? '?'}` };
}

/** First rung not asked yet, the first rung whose probe ran, or NOT_MEASURED. No chainId table. */
export function selectTier(answers: any) {
  for (const rung of LADDER) {
    if (answers[rung] === undefined) return { rung, status: 'ask' };
    const c = classifyProbe(rung[0], answers[rung]);
    if (c.cls === 'ok') return { rung, status: 'run' };
    if (c.cls !== 'down') return { rung: null, status: 'NOT_MEASURED', why: c.why };
  }
  return { rung: null, status: 'NOT_MEASURED', why: 'no tier answered' };
}

/** A token-call answer: ok, or not measured with the raw code. Never a step-down (decision 12). */
export function classifyToken(resp: any) {
  const k = classifyRpcReply(resp);
  if (k.cls === 'result' && k.result !== null) return { cls: 'ok' };
  if (k.cls === 'unavailable') return { cls: 'not-measured', code: resp?.httpStatus ?? null, why: 'provider unavailable' + (resp?.httpStatus ? ' (http ' + resp.httpStatus + ')' : '') };
  const e: any = k.cls === 'error' ? k : {};
  return { cls: 'not-measured', code: e.code ?? null, why: `node error ${Number.isSafeInteger(e.code) ? e.code : '?'}` };
}

/** Tier A retries by CODE, each once: -38021 (timestamps out of order) -> node clock; -38013 (intrinsic gas) -> l1gas. */
export function aRetry(res: any, done: any) {
  if (res?.status !== 'NOT_MEASURED') return null;
  if (res.code === -38021 && !done.includes('nodeclock')) return 'nodeclock';
  if (res.code === -38013 && !done.includes('l1gas')) return 'l1gas';
  return null;
}

/**
 * Verdict over the tiers that actually ran. A tier that is missing (unsupported, not measured) is
 * never read as a value: with none present the result is WARN (not measured). With several, the
 * infimum by meet() (lattice.ts, the one producer): a weaker tier that condemns wins over a stronger one
 * that measured; a value outside the lattice reads WARN. The tier names travel with the verdict.
 */
export function tierVerdict(perTier: Record<string, unknown>) {
  const ran = TIER_ORDER.filter((t) => Object.hasOwn(perTier, t) && perTier[t] !== undefined && perTier[t] !== null);
  if (ran.length === 0) return { v: 'WARN' as Verdict, why: 'not measured: no tier ran', tiers: [] as string[] };
  let v: Verdict = 'MEASURED';
  for (const t of ran) v = meet(v, perTier[t]);
  return { v, why: `infimum over tiers ${ran.join(',')}`, tiers: ran, best: ran[0] };
}

// ---------------------------------------------------------------- the step plan (shared by A and C)
const bal = (token: any, who: any) => encodeFunctionData({ abi: ERC20_ABI, functionName: 'balanceOf', args: [who] });
const supply = () => encodeFunctionData({ abi: ERC20_ABI, functionName: 'totalSupply' });
const approve = (spender: any, v: any) => encodeFunctionData({ abi: ERC20_ABI, functionName: 'approve', args: [spender, v] });
const transfer = (to: any, v: any) => encodeFunctionData({ abi: ERC20_ABI, functionName: 'transfer', args: [to, v] });
const quote = (tIn: any, tOut: any, v: any) => encodeFunctionData({ abi: QUOTER_ABI, functionName: 'previewPlan', args: [tIn, tOut, v] });
const swap = (route: any, v: any, to: any, deadline: any) => encodeFunctionData({ abi: ROUTER_ABI, functionName: 'swapExactIn', args: [route, v, 1n, to, deadline] });

/** Distinct non-V4 pools of one hop (a V4 leg keeps its tokens in the PoolManager: unmeasured). */
export function hopPools(legs: any) {
  const out: any[] = []; let v4 = false;
  for (const l of legs) { if (Number(l.kind) === KIND_V4) { v4 = true; continue; } if (!out.some((p: any) => lc(p) === lc(l.pool))) out.push(l.pool); }
  return { pools: out, v4 };
}

function snap(tag: any, ctx: any, X: any, pools: any, blk: any) {
  const s = [{ id: `${tag}:x`, blk, to: ctx.token, data: bal(ctx.token, X), kind: 'read' },
    { id: `${tag}:w`, blk, to: ctx.weth, data: bal(ctx.weth, X), kind: 'read' },
    { id: `${tag}:s`, blk, to: ctx.token, data: bal(ctx.token, ctx.token), kind: 'read' },
    { id: `${tag}:t`, blk, to: ctx.token, data: supply(), kind: 'read' }];
  pools.forEach((p: any, i: any) => s.push({ id: `${tag}:p${i}`, blk, to: ctx.token, data: bal(ctx.token, p), kind: 'read' }));
  return s;
}

const MAX_UINT = 2n ** 256n - 1n;
/**
 * The ordered steps for what is known so far. `X` is the actor (A: fresh EOA; C: Multicall3).
 * Blocks: 1 wrap+approve+quote; 2 buy; 3 approve+quote+sell; 4 transfers; L sell later (A only).
 * The sequence and the amounts follow XRayProbe.probe() (XRayProbe.sol:134-175) so the Δ match.
 * `alt` (the confirmation round, tier A): the same amounts, but each sale's approval is unlimited and given one
 * block before the sale. The approval is a free choice of the probe, so an honest token answers both rounds alike.
 */
export function planSteps(ctx: any, known: any, tier: any, alt = false) {
  const X = tier === 'C' ? MC3 : ctx.X;
  const st: any[] = [];
  st.push({ id: 'wrap', blk: 1, to: ctx.weth, data: encodeFunctionData({ abi: ERC20_ABI, functionName: 'deposit' }), value: ctx.buyIn, kind: 'call' });
  st.push({ id: 'approveIn', blk: 1, to: ctx.weth, data: approve(ctx.router, ctx.buyIn), kind: 'bool' });
  st.push({ id: 'quoteBuy', blk: 1, to: ctx.quoter, data: quote(ctx.weth, ctx.token, ctx.buyIn), kind: 'quote' });
  if (!known.routeBuy) return st;
  const bp = hopPools(known.routeBuy.hops[known.routeBuy.hops.length - 1].legs);
  st.push(...snap('buyA', ctx, X, bp.pools, 2));
  st.push({ id: 'buy', blk: 2, to: ctx.router, data: swap(known.routeBuy, ctx.buyIn, X, ctx.deadline), kind: 'call' });
  st.push(...snap('buyB', ctx, X, bp.pools, 2));
  if (known.sellAmt === undefined || known.sellAmt === 0n) return st;
  st.push({ id: 'approveOut', blk: alt ? 2 : 3, to: ctx.token, data: approve(ctx.router, alt ? MAX_UINT : known.sellAmt), kind: 'bool' });
  st.push({ id: 'quoteSell', blk: 3, to: ctx.quoter, data: quote(ctx.token, ctx.weth, known.sellAmt), kind: 'quote' });
  if (!known.routeSell) return st;
  const sp = hopPools(known.routeSell.hops[0].legs);
  st.push(...snap('sellA', ctx, X, sp.pools, 3));
  st.push({ id: 'sell', blk: 3, to: ctx.router, data: swap(known.routeSell, known.sellAmt, X, ctx.deadline), kind: 'call' });
  st.push(...snap('sellB', ctx, X, sp.pools, 3));
  if (known.left === undefined) return st;
  if (known.tAmt > 0n) {
    st.push({ id: 'tr:x0', blk: 4, to: ctx.token, data: bal(ctx.token, X), kind: 'read' }, { id: 'tr:y0', blk: 4, to: ctx.token, data: bal(ctx.token, ctx.Y), kind: 'read' }, { id: 'tr:t0', blk: 4, to: ctx.token, data: supply(), kind: 'read' });
    st.push({ id: 'transfer', blk: 4, to: ctx.token, data: transfer(ctx.Y, known.tAmt), kind: 'bool' });
    st.push({ id: 'tr:x1', blk: 4, to: ctx.token, data: bal(ctx.token, X), kind: 'read' }, { id: 'tr:y1', blk: 4, to: ctx.token, data: bal(ctx.token, ctx.Y), kind: 'read' }, { id: 'tr:t1', blk: 4, to: ctx.token, data: supply(), kind: 'read' });
  }
  if (known.pAmt > 0n && known.poolTransferTo) {
    const P = known.poolTransferTo;
    // The token's own balance and the pair's anchor balance around the plain transfer (F3): either moving means a
    // tax to itself or a swap in the same transfer, and the pair delta is then not the transfer's tax.
    const W = known.poolTransferAnchor;
    const side = (i: number) => [{ id: `pt:s${i}`, blk: 4, to: ctx.token, data: bal(ctx.token, ctx.token), kind: 'read' },
      ...(W ? [{ id: `pt:o${i}`, blk: 4, to: W, data: bal(W, P), kind: 'read' }] : [])];
    st.push({ id: 'pt:x0', blk: 4, to: ctx.token, data: bal(ctx.token, X), kind: 'read' }, { id: 'pt:y0', blk: 4, to: ctx.token, data: bal(ctx.token, P), kind: 'read' }, { id: 'pt:t0', blk: 4, to: ctx.token, data: supply(), kind: 'read' }, ...side(0));
    st.push({ id: 'poolTransfer', blk: 4, to: ctx.token, data: transfer(P, known.pAmt), kind: 'bool' });
    st.push({ id: 'pt:x1', blk: 4, to: ctx.token, data: bal(ctx.token, X), kind: 'read' }, { id: 'pt:y1', blk: 4, to: ctx.token, data: bal(ctx.token, P), kind: 'read' }, { id: 'pt:t1', blk: 4, to: ctx.token, data: supply(), kind: 'read' }, ...side(1));
  }
  st.push({ id: 'rem', blk: 4, to: ctx.token, data: bal(ctx.token, X), kind: 'read' });
  if (tier !== 'A' || known.rem === undefined || known.rem === 0n) return st;
  st.push({ id: 'approveLater', blk: alt ? 4 : 5, to: ctx.token, data: approve(ctx.router, alt ? MAX_UINT : known.rem), kind: 'bool' });
  st.push({ id: 'quoteLater', blk: 5, to: ctx.quoter, data: quote(ctx.token, ctx.weth, known.rem), kind: 'quote' });
  if (!known.routeLater) return st;
  const lp = hopPools(known.routeLater.hops[0].legs);
  st.push(...snap('lateA', ctx, X, lp.pools, 5));
  st.push({ id: 'sellLater', blk: 5, to: ctx.router, data: swap(known.routeLater, known.rem, X, ctx.laterDeadline), kind: 'call' });
  st.push(...snap('lateB', ctx, X, lp.pools, 5));
  return st;
}

// ---------------------------------------------------------------- requests (every one pinned to ctx.block)
/**
 * Tier A reads (balances, supply) go through this forwarder, injected by a code override at a per-run address: the
 * actor calls it with target (20 bytes) ++ calldata, it STATICCALLs the target with all its gas and returns or reverts
 * with the target's bytes. A read sent straight to the token is a transaction of the actor in which the token can
 * write (balanceOf need not be view) and that no wallet ever sends; through a static frame a read writes nothing.
 * Hand-assembled; STATICCALL is its only call and it never writes (test/xray/static-reads.test.ts walks the opcodes).
 */
export const READ_FORWARDER = '0x' + [
  '6014', '36', '03', // len = calldatasize - 20
  '80', '6014', '6000', '37', // calldatacopy(0, 20, len)
  '6000', '6000', '82', '6000', // retSize 0, retOffset 0, argsSize len, argsOffset 0
  '6000', '35', '6060', '1c', '5a', 'fa', // staticcall(gas, calldata[0:20], 0, len, 0, 0)
  '3d', '6000', '6000', '3e', // returndatacopy(0, 0, returndatasize)
  '3d', '90', '6000', '90', '6028', '57', 'fd', // success ? jump : revert(0, returndatasize)
  '5b', 'f3', // return(0, returndatasize)
].join('');
/** The forwarder's code at F: the runtime, then F itself as data after RETURN, so its code hash differs on every run. */
export const readerCode = (F: string) => READ_FORWARDER + F.slice(2).toLowerCase();
const GAS: any ={ read: 300_000n, bool: 400_000n, call: 3_000_000n, quote: 8_000_000n };
export function stepGas(s: any) { return s.id === 'wrap' ? 150_000n : GAS[s.kind]; }

/**
 * Gas of a call in the confirmation round: what the first run measured it to use, with the headroom a wallet adds
 * (3/2 + 50,000, never above the first run's gas). The first run's fixed gas is the probe's choice, not a user's.
 */
export function confirmGas(used: bigint | null, first: bigint) { if (used === null) return first; const g = (used * 3n) / 2n + 50_000n; return g < first ? g : first; }

/**
 * Tier A: one eth_simulateV1 request. validation=true; every call carries gas and a fee (never fee-less).
 * `confirm` (gas used per step id, from the finished run): the confirmation round, planSteps(alt) at measured gas.
 */
export function prepareA(ctx: any, known: any, id: any = 1, confirm?: Record<string, bigint | null>) {
  if (!ctx.F) throw new Error('prepareA: the read forwarder F comes from the caller');
  const steps = planSteps(ctx, known, 'A', !!confirm);
  const blocks: any[] = [];
  for (const s of steps) {
    let b = blocks.find((x: any) => x.k === s.blk);
    if (!b) { b = { k: s.blk, calls: [] }; blocks.push(b); }
    const g0 = ctx.gas === 'l1gas' ? l1Gas(ctx.gasLimit, steps.length) : stepGas(s);
    const rd = s.kind === 'read';
    const c: any = { from: ctx.X, to: rd ? ctx.F : s.to, data: rd ? s.to.toLowerCase() + s.data.slice(2) : s.data, gas: hex(confirm ? confirmGas(confirm[s.id] ?? null, g0) : g0), maxFeePerGas: hex(ctx.fee.maxFee), maxPriorityFeePerGas: hex(ctx.fee.prio) };
    if (s.value) c.value = hex(s.value);
    b.calls.push(c);
  }
  const out = blocks.map((b: any, i: any) => {
    const o: any = { calls: b.calls };
    const bo = ctx.blockOverrides?.(b.k);
    if (bo) o.blockOverrides = bo;
    // Later block: the simulator fills the N-block gap with empty blocks whose base fee decays 12.5 %/block (~32 wei
    // at N=100); on Nitro the L1 poster gas (L1 cost / base fee) then exceeds any call gas (-38013). The later sell
    // runs at the pinned block's real base fee (deep-xray-tiers 6191343; measured live/nitro-later.mjs, 42161 and 4663).
    if (bo?.number) o.blockOverrides = { ...bo, baseFeePerGas: hex(ctx.block.baseFee) };
    if (i === 0) o.stateOverrides = { [ctx.X]: { balance: hex(ctx.xBalance) }, [ctx.F]: { code: readerCode(ctx.F) } };
    return o;
  });
  return { steps, req: { jsonrpc: '2.0', id, method: 'eth_simulateV1', params: [{ blockStateCalls: out, validation: true, traceTransfers: false }, hex(ctx.block.number)] } };
}

/** Tier C: one eth_call of Multicall3.aggregate3Value, from an address holding ETH, no overrides, pinned by hash. */
export function prepareC(ctx: any, known: any, id: any = 1) {
  const steps = planSteps(ctx, known, 'C');
  const calls = steps.map((s: any) => ({ target: s.to, allowFailure: true, value: s.value ?? 0n, callData: s.data }));
  const data = encodeFunctionData({ abi: MC3_ABI, functionName: 'aggregate3Value', args: [calls] });
  const gas = steps.reduce((a: any, s: any) => a + stepGas(s), 0n);
  return { steps, req: { jsonrpc: '2.0', id, method: 'eth_call', params: [{ from: ctx.funder, to: MC3, value: hex(ctx.buyIn), data, gas: hex(gas), gasPrice: hex(ctx.fee.gasPrice) }, { blockHash: ctx.block.hash }] } };
}

/** Tier B: the pinned XRayProbe runtime injected at a fresh X (as deep-xray/live/probeB.mjs), same block, fee-carrying. */
export const GAS_B = 30_000_000n;
/** Nitro charges L1 gas inside the call gas (-38013 under a fixed 300k): one bound per call, never above GAS_B. */
export function l1Gas(gasLimit: any, n: any) { const g = BigInt(gasLimit) / BigInt(n); return g < GAS_B ? g : GAS_B; }
export function prepareB(ctx: any, X: any, id: any = 1) {
  const params: any = { router: ctx.router, quoter: ctx.quoter, weth: ctx.weth, token: ctx.token, buyIn: ctx.buyIn, sellFracBps: ctx.sellFracBps,
    transferFracBps: ctx.transferFracBps, transferTo: ctx.Y, poolFracBps: ctx.poolFracBps, gasCap: 0n };
  const data = encodeFunctionData({ abi: PROBE.abi, functionName: 'probe', args: [params] });
  return { req: { jsonrpc: '2.0', id, method: 'eth_call', params: [{ from: X, to: X, data, gas: hex(GAS_B), gasPrice: hex(ctx.fee.gasPrice) },
    { blockHash: ctx.block.hash }, { [X]: { code: PROBE.runtime, balance: hex(ctx.buyIn + GAS_B * ctx.fee.gasPrice * 2n) } }] } };
}

/**
 * The probe of a rung (decision 12): the SAME request shape as the rung's real calls (method, override
 * kinds, pinned block, gas, fee keys) with a trivial target, 1 wei from the fresh sender to Y. Overrides
 * and gas are taken from the rung's own first request (one producer). Gas = the largest call gas of the rung.
 */
export function prepareProbe(rung: any, ctx: any, id: any = 1) {
  const tier = rung[0];
  if (tier === 'A') {
    const real = (prepareA(ctx, {}).req.params[0] as any).blockStateCalls;
    const gmax = real.flatMap((b: any) => b.calls).reduce((m: any, c: any) => (BigInt(c.gas) > m ? BigInt(c.gas) : m), 0n);
    const b0: any = { calls: [{ from: ctx.X, to: ctx.Y, data: '0x', value: '0x1', gas: hex(gmax), maxFeePerGas: hex(ctx.fee.maxFee), maxPriorityFeePerGas: hex(ctx.fee.prio) }] };
    if (real[0].blockOverrides) b0.blockOverrides = real[0].blockOverrides;
    b0.stateOverrides = real[0].stateOverrides;
    const pin = hex(ctx.block.number);
    return { req: { jsonrpc: '2.0', id, method: 'eth_simulateV1', params: [{ blockStateCalls: [b0], validation: true, traceTransfers: false }, pin] } };
  }
  if (tier === 'B') {
    return { req: { jsonrpc: '2.0', id, method: 'eth_call', params: [{ from: ctx.X, to: ctx.Y, value: '0x1', gas: hex(GAS_B), gasPrice: hex(ctx.fee.gasPrice) },
      { blockHash: ctx.block.hash }, { [ctx.X]: { code: PROBE.runtime, balance: hex(ctx.buyIn + GAS_B * ctx.fee.gasPrice * 2n) } }] } };
  }
  const cd = encodeFunctionData({ abi: MC3_ABI, functionName: 'aggregate3Value', args: [[{ target: ctx.Y, allowFailure: true, value: 1n, callData: '0x' }]] });
  const cg = prepareC(ctx, {}).req.params[0].gas;
  return { req: { jsonrpc: '2.0', id, method: 'eth_call', params: [{ from: ctx.funder, to: MC3, value: '0x1', data: cd, gas: cg, gasPrice: hex(ctx.fee.gasPrice) }, { blockHash: ctx.block.hash }] } };
}

// ---------------------------------------------------------------- decoding
/** Per-step results {ok, gas|null, ret} keyed by step id; null when the top-level answer is not usable. */
export function decodeA(steps: any, resp: any) {
  // A null or non-object block or call entry is an unusable answer (null -> NOT_MEASURED), never a TypeError.
  if (!Array.isArray(resp?.result) || resp.result.some((b: any) => !b || typeof b !== 'object')) return null;
  const flat = resp.result.flatMap((b: any) => b.calls ?? []);
  if (flat.some((c: any) => !c || typeof c !== 'object')) return null;
  if (flat.length !== steps.length) return null;
  const m: any = {};
  steps.forEach((s: any, i: any) => {
    const c = flat[i]; const ok = c.status === '0x1';
    // Some clients put the revert payload in error.data and leave returnData empty: take whichever carries bytes.
    const ret = !ok && (!c.returnData || c.returnData === '0x') && typeof c.error?.data === 'string' ? c.error.data : (c.returnData ?? '0x');
    m[s.id] = { ok, gas: c.gasUsed ? BigInt(c.gasUsed) : null, ret, ...(ok ? {} : { errMsg: String(c.error?.message ?? '').slice(0, 120) }) };
  });
  const H = ['number', 'timestamp', 'baseFeePerGas', 'gasLimit', 'miner', 'mixHash', 'difficulty', 'extraData', 'l1BlockNumber', 'sendCount', 'sendRoot', 'nonce', 'blobGasUsed', 'excessBlobGas'];
  const pick = (b: any) => Object.fromEntries(H.filter((k: any) => b[k] !== undefined).map((k: any) => [k, b[k]]));
  m._blocks = { count: resp.result.length, withCalls: resp.result.filter((b: any) => (b.calls ?? []).length).map(pick), first: pick(resp.result[0]), last: pick(resp.result[resp.result.length - 1]) };
  return m;
}
export function decodeC(steps: any, resp: any) {
  if (typeof resp?.result !== 'string' || resp.result === '0x') return null;
  let rs;
  try { rs = decodeFunctionResult({ abi: MC3_ABI, functionName: 'aggregate3Value', data: resp.result }); } catch { return null; }
  if (rs.length !== steps.length) return null;
  const m: any = {};
  steps.forEach((s: any, i: any) => { m[s.id] = { ok: rs[i].success, gas: null, ret: rs[i].returnData }; });
  return m;
}

const u256 = (r: any) => (r && r.ok && r.ret && r.ret.length >= 66 ? BigInt(r.ret.slice(0, 66)) : null);
const boolOk = (r: any) => { if (!r?.ok) return false; if (!r.ret || r.ret === '0x') return true; if (r.ret.length < 66) return false; return BigInt(r.ret.slice(0, 66)) === 1n; }; // XRayProbe.sol:310-314
function quoteOf(r: any) {
  if (!r?.ok) return null;
  try { const [pv] = (decodeFunctionResult as any)({ abi: QUOTER_ABI, functionName: 'previewPlan', data: r.ret }); return pv; } catch { return null; }
}

/** Steps present in both rounds must answer identically: otherwise the timeline is not reproducible. */
export function consistent(prev: any, cur: any) {
  if (!prev) return true;
  for (const k of Object.keys(prev)) { if (k.startsWith('_')) continue; if (!cur[k]) return false; if (cur[k].ok !== prev[k].ok || cur[k].ret !== prev[k].ret) return false; }
  return true;
}

/** Fold one round's answers into what is known; returns { known, done, why }. Amounts as XRayProbe. */
export function advance(ctx: any, known: any, m: any, tier: any) {
  const k: any = { ...known };
  if (!k.routeBuy) {
    const pv = quoteOf(m.quoteBuy);
    if (!pv || !pv.canExecute || pv.route.hops.length === 0) return { known: k, done: true, why: 'no buy route' };
    k.routeBuy = pv.route; return { known: k, done: false };
  }
  if (k.sellAmt === undefined) {
    if (!m.buy?.ok) return { known: k, done: true, why: 'buy reverted' };
    // Sized from what this buy delivered (the XRayProbe actor is fresh; Multicall3 at C may already hold the token).
    const held0 = u256(m['buyA:x']), held = u256(m['buyB:x']);
    if (held0 === null || held === null) return { known: k, done: true, why: 'balance after buy not measured' };
    k.sellAmt = held > held0 ? onGrid(((held - held0) * ctx.sellFracBps) / BPS) : 0n;
    return { known: k, done: k.sellAmt === 0n, why: k.sellAmt === 0n ? 'nothing to sell' : undefined };
  }
  if (!k.routeSell) {
    const pv = quoteOf(m.quoteSell);
    if (!pv || !pv.canExecute || pv.route.hops.length === 0) return { known: k, done: true, why: 'no sell route' };
    k.routeSell = pv.route;
    const first = pv.route.hops[0].legs.find((l: any) => Number(l.kind) !== KIND_V4);
    k.poolTransferTo = first ? first.pool : null;
    k.poolTransferAnchor = first ? pv.route.hops[0].tokenOut : null;
    return { known: k, done: false };
  }
  if (k.left === undefined) {
    const left = u256(m['sellB:x']);
    if (left === null) return { known: k, done: true, why: m.sell?.ok ? 'balance after sell not measured' : 'sell reverted' };
    k.left = left; k.tAmt = onGrid((left * ctx.transferFracBps) / BPS); k.pAmt = onGrid((left * ctx.poolFracBps) / BPS);
    return { known: k, done: false };
  }
  if (k.rem === undefined) {
    const rem = u256(m.rem);
    k.rem = rem === null ? 0n : rem;
    return { known: k, done: tier !== 'A' || k.rem === 0n, why: tier !== 'A' ? 'tier C: no later sell' : undefined };
  }
  if (!k.routeLater) {
    const pv = quoteOf(m.quoteLater);
    if (!pv || !pv.canExecute || pv.route.hops.length === 0) return { known: k, done: true, why: 'no later sell route' };
    k.routeLater = pv.route; return { known: k, done: false };
  }
  return { known: k, done: true };
}

function step(r: any) { return r ? { ok: !!r.ok, gas: r.gas, revertData: r.ok ? '0x' : (r.ret ?? '0x').slice(0, 2 + 512), ...(r.errMsg ? { errMsg: r.errMsg } : {}) } : { ok: false, ran: false, gas: null, revertData: '0x' }; }
function snapVals(m: any, tag: any) {
  const x = u256(m[`${tag}:x`]), w = u256(m[`${tag}:w`]), s = u256(m[`${tag}:s`]);
  let pools = 0n, okP = true, i = 0;
  for (; m[`${tag}:p${i}`]; i++) { const v = u256(m[`${tag}:p${i}`]); if (v === null) okP = false; else pools += v; }
  return { x, w, s, pools, okP, n: i };
}

/** The XRayProbe Result shape (field names identical), plus sellLater* for tier A. */
export function toResult(ctx: any, known: any, m: any, tier: any) {
  const r: any = { tier, wrap: step(m.wrap), approveIn: step(m.approveIn), quoteBuy: step(m.quoteBuy), buy: step(m.buy), approveOut: step(m.approveOut),
    quoteSell: step(m.quoteSell), sell: step(m.sell), transfer: step(m.transfer), poolTransfer: step(m.poolTransfer), unmeasured: 0n,
    buyQuotedNet: 0n, buyDelivered: 0n, buyPoolSent: 0n, buyHops: 0n, sellIn: 0n, sellPoolReceived: 0n, sellTokenSelfDelta: 0n,
    sellOut: 0n, sellQuotedNet: 0n, sellHops: 0n, transferSent: 0n, transferReceived: 0n, poolTransferTo: known.poolTransferTo ?? null,
    poolTransferSent: 0n, poolTransferReceived: 0n };
  r.approveIn.ok = boolOk(m.approveIn);
  const qb = quoteOf(m.quoteBuy); r.quoteBuy.ok = !!(qb && qb.canExecute);
  // safetyBuffer: the quote's deliberate under-statement (Quoter 1.0.0 :175-185); read so that A/C can require 0 (F1).
  if (qb) { r.buyQuotedNet = qb.netOut; r.buySafetyBuffer = qb.safetyBuffer; r.buyHops = BigInt(qb.route.hops.length); }
  const pv4 = (route: any, i: any) => route && hopPools(route.hops[i < 0 ? route.hops.length - 1 : i].legs).v4;
  if (m.buy) {
    const a = snapVals(m, 'buyA'), b = snapVals(m, 'buyB');
    if (a.x === null || b.x === null) r.unmeasured |= UM.BAL_X;
    if (a.w === null || b.w === null) r.unmeasured |= UM.WETH;
    if (!a.okP || !b.okP || pv4(known.routeBuy, -1)) r.unmeasured |= UM.POOL_BUY;
    if (r.buy.ok && a.x !== null && b.x !== null && a.w !== null && b.w !== null) {
      r.buyIn = a.w > b.w ? a.w - b.w : 0n; r.buyDelivered = b.x > a.x ? b.x - a.x : 0n; r.buyPoolSent = a.pools - b.pools;
    }
  }
  if (m.approveOut) r.approveOut.ok = boolOk(m.approveOut);
  const qs = quoteOf(m.quoteSell); if (m.quoteSell) r.quoteSell.ok = !!(qs && qs.canExecute);
  if (qs) { r.sellQuotedNet = qs.netOut; r.sellSafetyBuffer = qs.safetyBuffer; r.sellHops = BigInt(qs.route.hops.length); }
  if (m.sell) {
    const a = snapVals(m, 'sellA'), b = snapVals(m, 'sellB');
    if (a.x === null || b.x === null) r.unmeasured |= UM.BAL_X;
    if (a.w === null || b.w === null) r.unmeasured |= UM.WETH;
    if (!a.okP || !b.okP || pv4(known.routeSell, 0)) r.unmeasured |= UM.POOL_SELL;
    if (a.s === null || b.s === null) r.unmeasured |= UM.SELF;
    // Each amount from its own reads (5n): S, the pool and self deltas need the seller's balance, not WETH; sellOut needs WETH.
    if (r.sell.ok && a.x !== null && b.x !== null) {
      r.sellIn = a.x > b.x ? a.x - b.x : 0n; if (a.w !== null && b.w !== null) r.sellOut = b.w > a.w ? b.w - a.w : 0n;
      r.sellPoolReceived = b.pools - a.pools; r.sellTokenSelfDelta = (b.s ?? 0n) - (a.s ?? 0n);
    }
  }
  for (const [name, p, um] of [['transfer', 'tr', UM.BAL_Y], ['poolTransfer', 'pt', UM.POOL_SELL]]) {
    if (!m[name]) continue;
    r[name].ok = boolOk(m[name]);
    const x0 = u256(m[`${p}:x0`]), x1 = u256(m[`${p}:x1`]), y0 = u256(m[`${p}:y0`]), y1 = u256(m[`${p}:y1`]);
    if (x0 === null || x1 === null) r.unmeasured |= UM.BAL_X;
    if (y0 === null || y1 === null) r.unmeasured |= um;
    // The seller's debit needs only the seller's balance (5n): an unread receiver must not drop the own-balance floor.
    if (r[name].ok && x0 !== null && x1 !== null) r[name + 'Sent'] = x0 > x1 ? x0 - x1 : 0n;
    if (r[name].ok && x0 !== null && x1 !== null && y0 !== null && y1 !== null) r[name + 'Received'] = y1 > y0 ? y1 - y0 : 0n;
  }
  if (m.poolTransfer) {
    // Unread stays absent (not measured), never 0 (F3).
    const s0 = u256(m['pt:s0']), s1 = u256(m['pt:s1']), o0 = u256(m['pt:o0']), o1 = u256(m['pt:o1']);
    if (s0 !== null && s1 !== null) r.poolTransferTokenSelfDelta = s1 - s0;
    if (o0 !== null && o1 !== null) r.poolTransferPairAnchorDelta = o1 - o0;
  }
  if (tier === 'A' && m.sellLater) {
    r.sellLater = step(m.sellLater);
    const a = snapVals(m, 'lateA'), b = snapVals(m, 'lateB');
    if (r.sellLater.ok && a.x !== null && b.x !== null) {
      // WETH gates only the output: the own-balance floor needs the debit and SELF, not WETH (as at B).
      r.sellLaterIn = a.x > b.x ? a.x - b.x : 0n;
      if (a.w !== null && b.w !== null) r.sellLaterOut = b.w > a.w ? b.w - a.w : 0n;
      // The later pool delta is measured only when every pool balance was read (as UM.POOL_SELL for the sale at B).
      if (a.okP && b.okP && !pv4(known.routeLater, 0)) r.sellLaterPoolReceived = b.pools - a.pools;
      // The token's own balance across the later sale (X1); unread stays absent (not measured), never 0.
      if (a.s !== null && b.s !== null) r.sellLaterTokenSelfDelta = b.s - a.s;
    }
  }
  if (tier === 'A' && m.quoteLater) {
    const ql = quoteOf(m.quoteLater); r.quoteLater = { ok: !!(ql && ql.canExecute) };
    if (ql) { r.sellLaterQuotedNet = ql.netOut; r.sellLaterSafetyBuffer = ql.safetyBuffer; }
  }
  // Continuity (A, C): the actor's balance and the token's supply move only inside the probe's own moves. The reads that
  // exist are walked in plan order; two consecutive reads that are not one move's before and after are a gap (an approval,
  // a quote, the blocks to the later sale) and must not differ. measure() decides what a difference means.
  r.actorGaps = gaps(m, CONT.x);
  r.supplyGaps = gaps(m, CONT.t);
  r.supplyMinted = {};
  for (const [a, b, name] of CONT.t.moves) {
    if (!(a in m) || !(b in m)) continue;
    const s0 = u256(m[a]), s1 = u256(m[b]);
    r.supplyMinted[name] = s0 === null || s1 === null ? null : s1 > s0 ? s1 - s0 : 0n;
  }
  return r;
}

/** The reads of each chain in plan order and the [before, after, move] pairs that bracket a move. */
const MOVES = ['buy', 'sell', 'transfer', 'poolTransfer', 'sellLater'] as const;
const CONT = {
  x: { order: ['buyA:x', 'buyB:x', 'sellA:x', 'sellB:x', 'tr:x0', 'tr:x1', 'pt:x0', 'pt:x1', 'rem', 'lateA:x', 'lateB:x'],
    moves: [['buyA:x', 'buyB:x'], ['sellA:x', 'sellB:x'], ['tr:x0', 'tr:x1'], ['pt:x0', 'pt:x1'], ['lateA:x', 'lateB:x']].map(([a, b], i) => [a, b, MOVES[i]]) },
  t: { order: ['buyA:t', 'buyB:t', 'sellA:t', 'sellB:t', 'tr:t0', 'tr:t1', 'pt:t0', 'pt:t1', 'lateA:t', 'lateB:t'],
    moves: [['buyA:t', 'buyB:t'], ['sellA:t', 'sellB:t'], ['tr:t0', 'tr:t1'], ['pt:t0', 'pt:t1'], ['lateA:t', 'lateB:t']].map(([a, b], i) => [a, b, MOVES[i]]) },
};
function gaps(m: any, c: { order: string[]; moves: string[][] }) {
  const ids = c.order.filter((id) => id in m);
  const out: { what: string; before: bigint | null; after: bigint | null }[] = [];
  for (let i = 1; i < ids.length; i++) {
    if (c.moves.some(([a, b]) => a === ids[i - 1] && b === ids[i])) continue;
    out.push({ what: `${ids[i - 1]} -> ${ids[i]}`, before: u256(m[ids[i - 1]]), after: u256(m[ids[i]]) });
  }
  return out;
}

/** What a tier cannot measure, by construction (reported next to every result). */
export const TIER_LIMITS = {
  A: ['every call carries a fixed gas (a Router sale 3,000,000; after an intrinsic-gas retry, a share of the block gas limit): a sale that needs more runs out of gas and reads as a failed sale, so a token whose sale costs more is CONDEMN here (errs toward condemning)',
    'no direct sale to the pair: a Router sale that fails is not retried as a transfer to the pair and pair.swap, so it is CONDEMN with the direct sale not measured, even when only our route fails',
    'Nitro chains: block.number seen by contracts is the L1 number; a later-sell gap in L2 blocks does not move it',
    'one later sell, at one point N blocks on (block B+4+N, about N block times later; N in conditions.blocksLater, XrayInput.N, default 100): a tax or limit that turns on by block or time after it, or only in between, is not measured',
    'transfer to the pair: a fee paid to another wallet that donates tokens back into the pair in the same transfer (no swap) offsets the pair balance; no balance read separates it, so that fee is understated',
    'later sell of a fee-on-transfer token: the Router prices it on pair balance minus reserve, so it also takes what the transfer to the pair left in the pair; the seller gets more than the quote and the later sell is NOT_MEASURED (over-credit); that excess is not modelled',
    'buy of a fee-on-transfer token: the Router moves it twice (pool to router, router to buyer), each taxed, but the buy tax is read as one move (D = (1 - t) * net), so it is over-stated (conservative), not measured as two',
    'amounts: the sale and transfer fractions are drawn per run, and every amount is floored to a multiple of GRID (10,000 base units), where a token-side tax reads exactly; a buy that delivers less than one step is not measured, the later sale sells the whole remainder (off the grid), and the anchor-side reading goes through the pair price, so near maxTaxBps it can read 1 bps high (errs toward condemning)',
    'continuity: the actor balance and totalSupply() are read around every move and must not change between moves (an approval, a quote, the blocks before the later sale); a fall of the actor balance is a tax floor, any other change, or supply minted inside a move, is NOT_MEASURED. A balance that grows with time alone (a rebasing or interest-bearing token) therefore reads NOT_MEASURED at the later sale, and a token that misreports totalSupply() is not seen minting',
    'reads: every balance and totalSupply() read is a STATICCALL by a forwarder injected at a per-run address with a per-run code hash, never a transaction of the actor; a token that tells the forwarder by inspecting its code, or a static frame, can still answer it a different balance (as at tier B, whose injected probe also reads by STATICCALL)',
    'the actor has no history before the run (unless XrayInput.X is given, e.g. the user\'s own address): a tax keyed to an account\'s past approvals, sales, recipients or age is measured only for that history; the free choices of the probe (approval amount and block, call gas) are varied in a confirmation round, and a token that answers them differently is NOT_MEASURED'],
  B: ['tx.origin has code (the injected probe)', 'continuity: the injected probe reads no balance or supply between its moves, so a fee taken on approval or supply minted to the pair is not measured', 'amounts: the fractions are drawn per run but the injected probe sizes them on-chain, off the grid: a tax the token rounds up can read 1 bps high (errs toward condemning)', 'transfer to the pair: the token contract balance is not read, so its tax is not measured',
    'the quote safety buffer is not read: a tax is MEASURED only when it plus the protocol maximum (10 bps) is below maxTaxBps', 'no later sell (one block)', 'block number/time = pinned block B, not B+1',
    'buy of a fee-on-transfer token: the Router moves it twice (pool to router, router to buyer), each taxed, but the buy tax is read as one move (D = (1 - t) * net), so it is over-stated (conservative), not measured as two'],
  C: ['no direct sale to the pair: a Router sale that fails is not retried as a transfer to the pair and pair.swap, so it is CONDEMN with the direct sale not measured, even when only our route fails',
    'amounts: the sale and transfer fractions are drawn per run, and every amount is floored to a multiple of GRID (10,000 base units), where a token-side tax reads exactly; a buy that delivers less than one step is not measured, the later sale sells the whole remainder (off the grid), and the anchor-side reading goes through the pair price, so near maxTaxBps it can read 1 bps high (errs toward condemning)',
    'continuity: the actor balance and totalSupply() are read around every move and must not change between moves; a fall of the actor balance is a tax floor, any other change, or supply minted inside a move, is NOT_MEASURED; a token that misreports totalSupply() is not seen minting',
    'reads: balances and totalSupply() are read by CALL from Multicall3 (no code override at tier C), so a read is a call the token can write in: a token that marks an account on a read and exempts it later is not measured',
    'tx.origin = the funding address (has code if it is WETH)', 'msg.sender and recipient = Multicall3 (has code)', 'no later sell (one block)', 'no per-step gas (aggregate3Value returns none)', 'block number/time = pinned block B',
    'transfer to the pair: a fee paid to another wallet that donates tokens back into the pair in the same transfer (no swap) offsets the pair balance; no balance read separates it, so that fee is understated',
    'buy of a fee-on-transfer token: the Router moves it twice (pool to router, router to buyer), each taxed, but the buy tax is read as one move (D = (1 - t) * net), so it is over-stated (conservative), not measured as two'],
};
