// A fake JSON-RPC node for the xray (port of deep-xray-tiers@1998a4d test/fake.mjs): a mini EVM by selector
// (WETH deposit/approve, Quoter.previewPlan, Router.swapExactIn, ERC20 transfer/balanceOf); state is rebuilt per
// request (eth_call / eth_simulateV1 keep nothing). It also answers the pin batches: chainId, block number, gas
// price, six headers and eth_getCode. Router, quoter and Multicall3 code are the real Base runtimes, read once by
// eth_getCode at block 56632655 (fixtures/base-56632655-code.json), so the codehash pins pass unmodified.
// Injections: probe answers per rung, token-call errors per rung and round, -38021 when a block overrides number
// and time, -38013 when a call gas < 500000 (Nitro L1 gas), token without code, Multicall3 with foreign code.
import { readFileSync } from 'node:fs';
import { decodeFunctionData, encodeFunctionResult, encodeErrorResult, getAddress } from 'viem';
import { QUOTER_ABI, ROUTER_ABI, ERC20_ABI, MC3_ABI, MC3, PROBE } from '../../src/xray/abi.js';
import { XRAY_DEPLOYMENTS } from '../../src/xray/ctx.js';
import { READ_FORWARDER } from '../../src/xray/tiers.js';
import type { Rpc } from '../../src/xray/step.js';

const FX = JSON.parse(readFileSync(new URL('./fixtures/base-56632655-code.json', import.meta.url), 'utf8'));
export const BASE_CODE: Record<string, string> = FX.code;
export const POOL = getAddress('0x' + '9b'.repeat(20));
export const TOKEN = getAddress('0x' + '7a'.repeat(20));
export const RATE = 1000n;
export const LATEST = 56632665;
/** Pool reserves of token and WETH: a swap moves tokens OUT of the pool, so the pool delta is measurable (W2-core-6). */
export const RESERVE = 10n ** 30n;
/** totalSupply() of TOKEN before any move; every credit and debit of TOKEN moves it (a tax the fake burns lowers it). */
export const SUPPLY0 = 10n ** 33n;
/** A wallet of the token's owner (fees the token sends away from the movers). */
export const DEV = getAddress('0x' + 'de'.repeat(20));
const BPS = 10_000n, FEE = 28n; // Router 1.0.0 PROTOCOL_FEE_BPS, taken on the swap output (measure.ts: D = (1 - t) * P * (1 - fee))
/** What the deployed Router 1.0.0 delivers from `x` received on a swap quoted at `gross` (Sourcify exact match, Base
 *  0x2a779f9Be49aac57495A8B6467Cc325a8a47Eb9f, BlazePhoenixRouter.sol:410-422): fee = floor(min(x, gross) * 28 / 1e4), the
 *  part above the quoted gross is fee-exempt surplus. */
const routerNet = (x: bigint, gross: bigint) => x - ((x < gross ? x : gross) * FEE) / BPS;
/** The tax a token takes on v, rounded down (default) or up (`taxRound: 'ceil'`). */
const taxOf = (o: FakeOpts, v: bigint) => { const n = v * (o.taxBps ?? 0n); return o.taxRound === 'ceil' ? (n + BPS - 1n) / BPS : n / BPS; };
const taxed = (o: FakeOpts, v: bigint) => v - taxOf(o, v);
/** What the deployed Quoter 1.0.0 publishes for a gross output (Sourcify exact match, Base
 *  0x4cEF0615614B212895F45Aa1D4833B16666E18d3, BlazePhoenixQuoter.sol:163-165, :184-185): the protocol fee rounded DOWN
 *  comes off first, then the safety buffer (sBps of the after-fee amount, rounded down). bp-dex HEAD rounds both up; the
 *  probe runs against the deployed contracts, so the fake follows them. */
function quoterNet(gross: bigint, sBps: bigint) {
  const afterFee = gross - (gross * FEE) / BPS, safetyBuffer = (afterFee * sBps) / BPS;
  return { afterFee, safetyBuffer, netOut: afterFee > safetyBuffer ? afterFee - safetyBuffer : 0n };
}
/** Constant-product pair with a 30 bps fee (uniswap-v2 getAmountOut). */
const amountOut = (i: bigint, rIn: bigint, rOut: bigint) => (i * 997n * rOut) / (rIn * 1000n + i * 997n);
/** Curve-mode pair reserves (token, WETH): 1 WETH against 1000 tokens, so a 1e15 wei buy moves the price (~0.1 %). */
export const CURVE_RT = 10n ** 21n, CURVE_RW = 10n ** 18n;
const lc = (a: unknown) => String(a).toLowerCase();
const hex = (n: bigint | number) => '0x' + BigInt(n).toString(16);
const ERR = (s: string) => encodeErrorResult({ abi: [{ type: 'error', name: 'Error', inputs: [{ name: 'm', type: 'string' }] }], errorName: 'Error', args: [s] });
export const BPC_TRANSFER = ERR('BPC:transfer');
function zero(p: any): any {
  if (p.type.endsWith('[]')) return [];
  if (p.type === 'tuple') return Object.fromEntries(p.components.map((c: any) => [c.name, zero(c)]));
  if (p.type === 'bool') return false;
  if (p.type === 'address') return '0x0000000000000000000000000000000000000000';
  if (p.type === 'bytes') return '0x';
  if (p.type === 'bytes32') return '0x' + '00'.repeat(32);
  return 0n;
}
const QO: any = (QUOTER_ABI as any)[0].outputs;
function preview(tIn: string, tOut: string, amt: bigint, can: boolean, q?: { gross: bigint; safetyBuffer: bigint; netOut: bigint }) {
  const pv = zero(QO[0]);
  const legT = QO[0].components.find((c: any) => c.name === 'route').components.find((c: any) => c.name === 'hops').components.find((c: any) => c.name === 'legs');
  const leg = { ...zero({ ...legT, type: 'tuple' }), pool: POOL, kind: 2, amountIn: amt };
  // Proportional mode: a buy is quoted net of the protocol fee its execution charges (exec, swapExactIn); a sale is
  // executed without the fee, so it is quoted without it. Curve mode passes the Quoter's own figures (quoterNet).
  const out = q ? q.gross : lc(tIn) === lc(TOKEN) ? amt / RATE : amt * RATE;
  pv.route.hops = can ? [{ tokenIn: tIn, tokenOut: tOut, amountIn: amt, expectedOut: out, legs: [leg] }] : [];
  pv.canExecute = can; pv.netOut = q ? q.netOut : lc(tIn) === lc(TOKEN) ? out : quoterNet(out, 0n).netOut;
  if (q) { pv.safetyBuffer = q.safetyBuffer; pv.protocolFee = out - quoterNet(out, 0n).afterFee; }
  return encodeFunctionResult({ abi: QUOTER_ABI as any, functionName: 'previewPlan', result: [pv, zero(QO[1]), false] } as any);
}
export type FakeOpts = {
  probe?: Record<string, unknown>; tokenErr?: Record<string, Record<number, unknown>>; nodeclockErr?: boolean; l1gasErr?: boolean;
  noRoute?: boolean; noSellRoute?: boolean; nitroLater?: boolean; buyRevert?: boolean; sellRevert?: boolean; tokenCode?: string; mc3Code?: string; chainId?: number;
  /** Fee-on-transfer tax of TOKEN in bps, on every token move (pool -> buyer, seller -> pool, wallet transfers). */
  taxBps?: bigint;
  /** How the token rounds its tax: down (default) or up. */
  taxRound?: 'floor' | 'ceil';
  /** M5: on approve, the token moves balances: `actor` added to the approver, `other` to DEV (a debit with no credit burns);
   *  `n` = the approver's earlier approvals of TOKEN in the same simulation. */
  onApprove?: (bal: bigint, n: number) => { actor?: bigint; other?: bigint };
  /** M5: on every move to the pair (the sale, the transfer to the pair), this many bps go to DEV and the same is minted to the pair. */
  mintToPairBps?: bigint;
  /** On the buy or on a wallet transfer of TOKEN (`on`): feeBps of the amount go to DEV and mintBps of it are minted
   *  to the receiver, so the receiver's loss (feeBps - mintBps) understates the fee. */
  receiverMint?: { on: 'buy' | 'transfer'; feeBps: bigint; mintBps: bigint };
  /** V4-verif: sell-only tax (transfers TO the pool) paid to `holder` (default TOKEN itself); before crediting, when the
   *  holder holds >= cap it sells `cap` into the same pool (swapback, uniswap-v2 template). `start` seeds the holder. */
  swapback?: { taxBps: bigint; cap: bigint; start: bigint; holder?: string };
  /** Curve mode (step plans, tiers A and C): an x*y=k pair with a 30 bps pair fee whose reserves follow every swap in
   *  the request; quotes as the Quoter (protocol fee 28 bps, then `safetyBps` of buffer, default 0); the Router takes
   *  the fee on the swap output (buy and sell, as the live 1.0.0 goldens show). A plain transfer to the pair moves its
   *  balance only (no sync). A sale follows Router 1.0.0 _execV2Amt (BlazePhoenixRouter.sol:546-583): when the pair
   *  received exactly the amount sent it is priced on that amount (any excess already in the pair stays out of the
   *  output); when it received less (fee-on-transfer) it is priced on balance - reserve, which sweeps in the excess.
   *  Every swap then syncs the reserves to the balances (uniswap-v2 _update). Not combined with swapback;
   *  the tier B probe answer stays proportional. */
  curve?: { rt?: bigint; rw?: bigint; safetyBps?: bigint };
  /** A token that discriminates: `taxBps` applies to a call only when gate(call) is true, else the call is untaxed. The
   *  call carries what a token can observe: sender, function, args, call gas, fee fields, simulated block index and the
   *  sender's own history in this request (approvals, token reads, recipients, sales). */
  gate?: (c: GateCall) => boolean;
};
export type GateCall = { from: string; fn: string; args: any[]; gas: bigint | null; maxFee: bigint | null; prio: bigint | null; gasPrice: bigint | null;
  blk: number; baseFee: bigint; bal: bigint; h: { approves: { spender: string; amount: bigint; blk: number }[]; reads: number[]; recipients: string[]; sells: number } };
export type CallMeta = { gas: bigint | null; maxFee: bigint | null; prio: bigint | null; gasPrice: bigint | null; blk: number; baseFee: bigint };
const NOMETA: CallMeta = { gas: null, maxFee: null, prio: null, gasPrice: null, blk: 0, baseFee: 0n };
function exec(st: any, o0: FakeOpts, weth: string, actor: string, to: string, data: string, value: bigint, meta: CallMeta = NOMETA) {
  let o = o0;
  if (o0.gate && lc(to) !== lc(weth)) {
    let f0: any = null;
    try { f0 = decodeFunctionData({ abi: [...ERC20_ABI, ...QUOTER_ABI, ...ROUTER_ABI] as any, data: data as `0x${string}` }); } catch { /* not decodable */ }
    const hs = (st.__hist ??= {});
    const h = (hs[lc(actor)] ??= { approves: [], reads: [], recipients: [], sells: 0 });
    if (f0) {
      const fn = f0.functionName;
      if (!o0.gate({ from: actor, fn, args: [...f0.args ?? []], ...meta, bal: st[lc(TOKEN)]?.[lc(actor)] ?? 0n, h: structuredClone(h) })) o = { ...o0, taxBps: 0n };
      // The token records what it can see: approvals of TOKEN, reads of TOKEN as a transaction, recipients, sales.
      if (lc(to) === lc(TOKEN) && fn === 'approve') h.approves.push({ spender: lc(f0.args[0]), amount: f0.args[1], blk: meta.blk });
      if (lc(to) === lc(TOKEN) && fn === 'balanceOf') h.reads.push(meta.blk);
      if (lc(to) === lc(TOKEN) && fn === 'transfer' && !h.recipients.includes(lc(f0.args[0]))) h.recipients.push(lc(f0.args[0]));
      if (fn === 'swapExactIn' && lc(f0.args[0].hops[0].tokenIn) === lc(TOKEN)) h.sells++;
    }
  }
  const sb = o.swapback, H = sb ? (sb.holder ?? TOKEN) : '', cv = o.curve;
  const pool0 = (t: string) => (cv ? (lc(t) === lc(TOKEN) ? cv.rt ?? CURVE_RT : cv.rw ?? CURVE_RW) : RESERVE);
  const bal = (t: string, a: string): bigint => st[lc(t)]?.[lc(a)] ?? (lc(a) === lc(POOL) ? pool0(t) : sb && lc(t) === lc(TOKEN) && lc(a) === lc(H) ? sb.start : 0n);
  // Curve-mode reserves (token, WETH), updated by swaps only.
  const res = cv ? (st.__res ??= { t: pool0(TOKEN), w: pool0(weth) }) : null;
  // swapback + sell tax on a move of v tokens from `from` to the pool; returns what the pool is credited for the mover.
  const toPool = (from: string, v: bigint): bigint => {
    const tax = (v * sb!.taxBps) / BPS;
    if (bal(TOKEN, H) >= sb!.cap) { add(TOKEN, H, -sb!.cap); add(TOKEN, POOL, sb!.cap); add(weth, POOL, -sb!.cap / RATE); add(weth, H, sb!.cap / RATE); }
    add(TOKEN, from, -v); add(TOKEN, H, tax); add(TOKEN, POOL, v - tax); return v - tax;
  };
  const add = (t: string, a: string, v: bigint) => { st[lc(t)] ??= {}; st[lc(t)][lc(a)] = bal(t, a) + v; if (lc(t) === lc(TOKEN)) st.__sup = (st.__sup ?? 0n) + v; };
  // A move of v to the pair that pays mintToPairBps to DEV and mints the same to the pair: the pair is credited v.
  const mintMove = (from: string, v: bigint) => { const f = (v * o.mintToPairBps!) / BPS; add(TOKEN, from, -v); add(TOKEN, DEV, f); add(TOKEN, POOL, v - f); add(TOKEN, POOL, f); };
  // receiverMint: what the receiver is credited for a move of v; the fee is paid to DEV, the mint has no sender.
  const rmGot = (v: bigint) => { const f = (v * o.receiverMint!.feeBps) / BPS; add(TOKEN, DEV, f); return v - f + (v * o.receiverMint!.mintBps) / BPS; };
  const ok = (ret = '0x') => ({ ok: true, ret });
  const rev = (ret: string) => ({ ok: false, ret });
  if (!data || data === '0x') return ok();
  let f: any;
  try { f = decodeFunctionData({ abi: [...ERC20_ABI, ...QUOTER_ABI, ...ROUTER_ABI] as any, data: data as `0x${string}` }); } catch { return rev('0x'); }
  const T = (r: unknown) => encodeFunctionResult({ abi: [...ERC20_ABI, ...ROUTER_ABI] as any, functionName: f.functionName, result: r } as any);
  switch (f.functionName) {
    case 'deposit': add(to, actor, value); return ok();
    case 'approve': if (o.onApprove && lc(to) === lc(TOKEN)) { const na = (st.__appr ??= {}); const d = o.onApprove(bal(TOKEN, actor), na[lc(actor)] ?? 0); na[lc(actor)] = (na[lc(actor)] ?? 0) + 1; add(TOKEN, actor, d.actor ?? 0n); add(TOKEN, DEV, d.other ?? 0n); } return ok(T(true));
    case 'totalSupply': return ok(T(SUPPLY0 + (lc(to) === lc(TOKEN) ? st.__sup ?? 0n : 0n)));
    case 'balanceOf': return ok(T(bal(to, f.args[0])));
    case 'previewPlan': {
      const can = !(o.noRoute || (o.noSellRoute && lc(f.args[0]) === lc(TOKEN)));
      if (!res) return ok(preview(f.args[0], f.args[1], f.args[2], can));
      const gross = lc(f.args[0]) === lc(TOKEN) ? amountOut(f.args[2], res.t, res.w) : amountOut(f.args[2], res.w, res.t);
      return ok(preview(f.args[0], f.args[1], f.args[2], can, { gross, ...quoterNet(gross, cv!.safetyBps ?? 0n) }));
    }
    case 'transfer': if (bal(to, actor) < f.args[1]) return rev(ERR('balance'));
      if (o.receiverMint?.on === 'transfer' && lc(to) === lc(TOKEN) && lc(f.args[0]) === lc(st.__wallet ??= f.args[0])) { add(TOKEN, actor, -f.args[1]); add(TOKEN, f.args[0], rmGot(f.args[1])); return ok(T(true)); }
      if (sb && lc(to) === lc(TOKEN) && lc(f.args[0]) === lc(POOL)) { toPool(actor, f.args[1]); return ok(T(true)); }
      if (o.mintToPairBps && lc(to) === lc(TOKEN) && lc(f.args[0]) === lc(POOL)) { mintMove(actor, f.args[1]); return ok(T(true)); } add(to, actor, -f.args[1]); add(to, f.args[0], lc(to) === lc(TOKEN) ? taxed(o, f.args[1]) : f.args[1]); return ok(T(true));
    case 'swapExactIn': {
      const [route, amt, , rcpt] = f.args;
      if (lc(route.hops[0].tokenIn) === lc(weth)) {
        if (o.buyRevert) return rev(BPC_TRANSFER);
        if (res) {
          const out = amountOut(amt, res.w, res.t), net = routerNet(taxed(o, out), out);
          add(weth, actor, -amt); add(weth, POOL, amt); add(TOKEN, POOL, -out); add(TOKEN, rcpt, net);
          res.t = bal(TOKEN, POOL); res.w = bal(weth, POOL); return ok(T(net));
        }
        const net = routerNet(o.receiverMint?.on === 'buy' ? rmGot(amt * RATE) : taxed(o, amt * RATE), amt * RATE);
        add(weth, actor, -amt); add(weth, POOL, amt); add(TOKEN, POOL, -amt * RATE); add(TOKEN, rcpt, net); return ok(T(net));
      }
      if (o.sellRevert) return rev(BPC_TRANSFER);
      if (bal(TOKEN, actor) < amt) return rev(ERR('balance')); // a token reverts a move above the balance
      if (res) {
        const got = taxed(o, amt);
        add(TOKEN, actor, -amt); add(TOKEN, POOL, got);
        const realIn = got === amt ? amt : bal(TOKEN, POOL) - res.t, out = amountOut(realIn, res.t, res.w);
        const net = routerNet(out, amountOut(amt, res.t, res.w));
        add(weth, POOL, -out); add(weth, rcpt, net); res.t = bal(TOKEN, POOL); res.w = bal(weth, POOL); return ok(T(net));
      }
      if (sb) { const g = toPool(actor, amt), w = g / RATE; add(weth, POOL, -w); add(weth, rcpt, w); return ok(T(w)); }
      if (o.mintToPairBps) { mintMove(actor, amt); const w = amt / RATE; add(weth, POOL, -w); add(weth, rcpt, w); return ok(T(w)); }
      const got = taxed(o, amt), wout = got / RATE;
      add(TOKEN, actor, -amt); add(TOKEN, POOL, got); add(weth, POOL, -wout); add(weth, rcpt, wout); return ok(T(wout));
    }
  }
  return rev('0x');
}
/** For a harness with its own exec(): a call to the read forwarder injected in the first block, as the call the
 *  forwarder makes (sender F, its target, its calldata); null for any other call. */
export function forwardedRead(bsc: any[], c: any): { actor: string; to: string; data: string } | null {
  const ov = bsc[0]?.stateOverrides ?? {};
  if (!Object.keys(ov).some((k) => lc(k) === lc(c.to) && String(ov[k].code ?? '').startsWith(READ_FORWARDER))) return null;
  return { actor: c.to, to: '0x' + String(c.data).slice(2, 42), data: '0x' + String(c.data).slice(42) };
}
/** A call to the read forwarder (tiers.ts READ_FORWARDER, injected by a code override): its STATICCALL of target ++
 *  calldata. A static frame cannot write, so the token records nothing (no gate, no history) and any function of the
 *  fake that moves state reverts. */
function readStatic(st: any, o: FakeOpts, weth: string, F: string, data: string, meta: CallMeta) {
  const target = '0x' + String(data).slice(2, 42), inner = '0x' + String(data).slice(42);
  let fn = '';
  try { fn = decodeFunctionData({ abi: ERC20_ABI as any, data: inner as `0x${string}` }).functionName; } catch { /* not a read */ }
  if (fn !== 'balanceOf' && fn !== 'totalSupply') return { ok: false, ret: '0x' };
  return exec(st, { ...o, gate: undefined }, weth, F, target, inner, 0n, meta);
}
export function rungOf(req: any) {
  if (req.method === 'eth_simulateV1') return req.params[0].blockStateCalls[0].blockOverrides?.prevRandao ? 'A:d4' : 'A:d2';
  return lc(req.params[0].to) === lc(MC3) ? 'C' : 'B';
}
export function isProbe(req: any) {
  if (req.method === 'eth_simulateV1') { const c = req.params[0].blockStateCalls.flatMap((b: any) => b.calls); return c.length === 1 && (!c[0].data || c[0].data === '0x'); }
  const p = req.params[0];
  if (lc(p.to) === lc(MC3)) { try { const [calls]: any = decodeFunctionData({ abi: MC3_ABI as any, data: p.data }).args; return calls.length === 1 && calls[0].callData === '0x'; } catch { return false; } }
  return lc(p.from) !== lc(p.to);
}
/** Synthetic headers B..B+5 (2 s apart) with the fields ctx reads. */
export function header(n: number) {
  return { number: hex(n), hash: '0x' + (n % 256).toString(16).padStart(2, '0').repeat(32), timestamp: hex(1_760_000_000 + 2 * n), baseFeePerGas: hex(5_000_000 + (n % 10) * 1000),
    gasLimit: hex(150_000_000), mixHash: '0x' + 'ab'.repeat(32), miner: '0x' + 'cd'.repeat(20) };
}
export function fakeNode(o: FakeOpts = {}) {
  const chainId = o.chainId ?? 8453;
  const weth = XRAY_DEPLOYMENTS[chainId].weth;
  const reqs: Rpc[] = []; const round: Record<string, number> = {};
  const code = (a: string): string => {
    const d = XRAY_DEPLOYMENTS[chainId];
    if (lc(a) === lc(d.router)) return BASE_CODE.router;
    if (lc(a) === lc(d.quoter)) return BASE_CODE.quoter;
    if (lc(a) === lc(MC3)) return o.mc3Code ?? BASE_CODE.mc3;
    if (lc(a) === lc(TOKEN)) return o.tokenCode ?? '0x6080604052';
    return '0x';
  };
  const one = (req: any): unknown => {
    reqs.push(req);
    const R = (result: unknown) => ({ jsonrpc: '2.0', id: 1, result });
    const E = (c: number, message: string) => ({ jsonrpc: '2.0', id: 1, error: { code: c, message } });
    if (req.method === 'eth_chainId') return R(hex(chainId));
    if (req.method === 'eth_blockNumber') return R(hex(LATEST));
    if (req.method === 'eth_gasPrice') return R(hex(6_000_000));
    if (req.method === 'eth_getBlockByNumber') return R(header(parseInt(req.params[0], 16)));
    if (req.method === 'eth_getCode') return R(code(req.params[0]));
    const rung = rungOf(req);
    // The key decides, not the value: an injected null is a reply (provider unavailable); an absent key keeps the default.
    if (isProbe(req)) { if (o.probe && Object.hasOwn(o.probe, rung)) return o.probe[rung]; }
    else { round[rung] = (round[rung] ?? 0) + 1; const t = o.tokenErr?.[rung]; if (t && Object.hasOwn(t, round[rung])) return t[round[rung]]; }
    if (req.method === 'eth_simulateV1') {
      const bsc = req.params[0].blockStateCalls;
      if (o.nodeclockErr && bsc.some((b: any) => b.blockOverrides?.number && b.blockOverrides?.time)) return E(-38021, 'block timestamps must be in order: 1794517811 <= 1794518979');
      // Nitro (deep-xray-tiers live/nitro-later.mjs, 42161 @523689908, 4663 @112876536): after ~99 empty simulated blocks the
      // base fee decays to ~32 wei, L1 poster gas exceeds any call gas -> -38013; a base fee override on the call block removes it.
      if (o.nitroLater && bsc.some((b: any) => b.blockOverrides?.number && b.calls.length && !b.blockOverrides.baseFeePerGas)) return E(-38013, 'err: intrinsic gas too low (supplied gas 30000000)');
      if (o.l1gasErr && bsc.some((b: any) => b.calls.some((c: any) => BigInt(c.gas) < 500000n))) return E(-38013, 'err: intrinsic gas too low (supplied gas 400000)');
      const st = {};
      const ov = bsc[0]?.stateOverrides ?? {};
      const fwd = (a: string) => Object.keys(ov).some((k) => lc(k) === lc(a) && String(ov[k].code ?? '').startsWith(READ_FORWARDER));
      const bf = BigInt(header(LATEST - 10).baseFeePerGas);
      return R(bsc.map((b: any, i: number) => ({ number: hex(1 + i), timestamp: b.blockOverrides?.time ?? '0x1', calls: b.calls.map((c: any) => {
        const meta: CallMeta = { gas: c.gas ? BigInt(c.gas) : null, maxFee: c.maxFeePerGas ? BigInt(c.maxFeePerGas) : null, prio: c.maxPriorityFeePerGas ? BigInt(c.maxPriorityFeePerGas) : null,
          gasPrice: c.maxFeePerGas ? (BigInt(c.maxFeePerGas) < bf + BigInt(c.maxPriorityFeePerGas ?? 0) ? BigInt(c.maxFeePerGas) : bf + BigInt(c.maxPriorityFeePerGas ?? 0)) : null,
          blk: b.blockOverrides?.number ? parseInt(b.blockOverrides.number, 16) - (LATEST - 10) : i + 1, baseFee: bf };
        const r = fwd(c.to) ? readStatic(st, o, weth, c.to, c.data, meta) : exec(st, o, weth, c.from, c.to, c.data, c.value ? BigInt(c.value) : 0n, meta);
        // Nitro (l1gasErr) counts the L1 poster gas in gasUsed, so a call's measured gas is above the 500,000 floor.
        const gu = o.l1gasErr ? '0x7a120' : '0x5208';
        return r.ok ? { status: '0x1', returnData: r.ret, gasUsed: gu, logs: [] }
          : { status: '0x0', returnData: '0x', gasUsed: gu, logs: [], error: { code: 3, message: 'execution reverted', data: r.ret } }; }) })));
    }
    if (req.method === 'eth_call') {
      const p = req.params[0];
      if (lc(p.to) === lc(MC3)) {
        const [calls]: any = decodeFunctionData({ abi: MC3_ABI as any, data: p.data }).args;
        const st = {};
        return R(encodeFunctionResult({ abi: MC3_ABI as any, functionName: 'aggregate3Value', result: calls.map((c: any) => { const r = exec(st, o, weth, MC3, c.target, c.callData, c.value, { ...NOMETA, gas: p.gas ? BigInt(p.gas) : null, gasPrice: p.gasPrice ? BigInt(p.gasPrice) : null, blk: 1 }); return { success: r.ok, returnData: r.ret }; }) } as any));
      }
      if (isProbe(req)) return R('0x');
      const out = zero((PROBE.abi as any).find((x: any) => x.name === 'probe').outputs[0]);
      const ran = o.noRoute ? ['wrap', 'approveIn', 'quoteBuy'] : o.noSellRoute ? ['wrap', 'approveIn', 'quoteBuy', 'buy', 'approveOut', 'quoteSell', 'transfer']
        : ['wrap', 'approveIn', 'quoteBuy', 'buy', 'approveOut', 'quoteSell', 'sell', 'transfer'];
      for (const k of ran) { out[k].ok = true; out[k].gas = 40000n; }
      if (!o.noRoute) out.buyHops = 1n;
      if (!o.noRoute && !o.noSellRoute) out.sellHops = 1n;
      if (o.sellRevert) { out.sell.ok = false; out.sell.revertData = BPC_TRANSFER; }
      // The probe's own deltas, in the same model as exec() (pool pays out, router fee on the buy output, token tax).
      const a: any = (decodeFunctionData({ abi: PROBE.abi as any, data: p.data }).args as any)[0];
      if (!o.noRoute) {
        const P = a.buyIn * RATE, D = routerNet(taxed(o, P), P);
        Object.assign(out, { buyIn: a.buyIn, buyQuotedNet: quoterNet(P, 0n).netOut, buyDelivered: D, buyPoolSent: P });
        const S = (D * a.sellFracBps) / BPS, left = D - S, tA = (left * a.transferFracBps) / BPS, pA = (left * a.poolFracBps) / BPS;
        Object.assign(out, { transferSent: tA, transferReceived: taxed(o, tA), poolTransferTo: POOL, poolTransferSent: pA, poolTransferReceived: taxed(o, pA) });
        out.poolTransfer.ok = pA > 0n; out.poolTransfer.gas = 40000n;
        if (!o.noSellRoute && !o.sellRevert) Object.assign(out, { sellIn: S, sellPoolReceived: taxed(o, S), sellOut: taxed(o, S) / RATE, sellQuotedNet: S / RATE });
      }
      return R(encodeFunctionResult({ abi: PROBE.abi as any, functionName: 'probe', result: out } as any));
    }
    return E(-32601, 'the method ' + req.method + ' does not exist/is not available');
  };
  return { transport: async (batch: Rpc[]) => batch.map(one), send: async (req: Rpc) => one(req), reqs };
}

/** Drive a sans-IO generator against a batch transport (test helper; the SDK's only loop is runXray). */
export async function drive<R>(g: Generator<Rpc[], R, unknown[]>, transport: (b: Rpc[]) => Promise<unknown[]>): Promise<R> {
  let r = g.next(undefined as unknown as unknown[]);
  while (!r.done) r = g.next(await transport(r.value));
  return r.value;
}
/** A pinned block built from the fake headers (B = LATEST - 10). */
export function fakeBlk(n = LATEST - 10) {
  const headers = [0, 1, 2, 3, 4, 5].map((k) => header(n + k));
  return { number: n, hash: headers[0].hash, timestamp: BigInt(headers[0].timestamp), baseFee: BigInt(headers[0].baseFeePerGas), headers, gasPrice: 6_000_000n };
}
