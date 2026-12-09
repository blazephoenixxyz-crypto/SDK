// =============================================================================
//  USD value of a token amount, measured on the BlazePhoenix Quoter and nothing
//  else: no oracle, no price API. Every number is the netOut the Quoter answers
//  for a real amount (after the protocol fee, including price impact), read in
//  Multicall3.aggregate3 eth_calls pinned to ONE block hash (EIP-1898), so every
//  via comes from the same block, even across a reorg.
//
//  The dollar token (CHAINS[chain].usdc: USDC, or USDG on Robinhood Chain) is
//  taken as 1 USD. The value is the MINIMUM over the vias that measured
//  something; a via that measured nothing is "not measured", never 0.
// =============================================================================

import { formatUnits, parseAbi } from 'viem';
import { FEE_BPS } from './constants.js';
import { BlazeError } from './errors.js';
import type { Address, ChainRef, Hex, Route, TokenRef } from './types.js';

/** Multicall3, same address on every EVM chain it is deployed to. */
export const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11';
export const MULTICALL3_ABI = parseAbi([
  'struct Call3 { address target; bool allowFailure; bytes callData; }',
  'struct Result { bool success; bytes returnData; }',
  'function aggregate3(Call3[] calls) payable returns (Result[] returnData)',
  'function getBlockNumber() view returns (uint256 blockNumber)',
]);

/** ArbSys precompile: on Arbitrum and Arbitrum Orbit chains `block.number` (and so
 *  Multicall3.getBlockNumber) is the L1 block; arbBlockNumber() is the L2 block that RPC
 *  block tags count, so the reported block and the pinned block are the same number. */
export const ARBSYS: Address = '0x0000000000000000000000000000000000000064';
export const ARBSYS_ABI = parseAbi(['function arbBlockNumber() view returns (uint256)']);
/** Chains whose block number is read from ArbSys: Arbitrum One and Robinhood Chain (Orbit). */
export const ARBSYS_BLOCK_CHAINS: readonly number[] = [42161, 4663];

/** Block snapshots one usdValue takes: a reorg that drops the pinned block hash restarts
 *  route discovery once on a new block; after that the value is 'not measured'. */
export const USD_SNAPSHOT_TRIES = 2;
/** Vias per call, the direct one included. */
export const USD_MAX_VIAS = 8;
/** WETH → dollar leg is priced at 1 WETH and scaled. */
const ONE_WETH = 10n ** 18n;
const UINT128_MAX = (1n << 128n) - 1n;

/** The marginal (unit) price ladder, the same numbers as the BlazePhoenix site's on-chain unit
 *  price: the probe is 1/USD_PROBE_DIVISOR of one whole token, each rung multiplies it by
 *  USD_LADDER_STEP, and a rung is final when it reads at least USD_LADDER_STEP dollar base units
 *  (its rounding is then at most 1/USD_LADDER_STEP of the value, the factor one rung adds). */
export const USD_PROBE_DIVISOR = 10_000n;
export const USD_LADDER_STEP = 1_000n;
export const USD_LADDER_RUNGS = 4;

export interface UsdValueRequest {
  chain?: ChainRef;
  /** Address or built-in symbol (ETH, WETH, USDC/USDG; BZPX where the chain pins it). */
  token: TokenRef;
  /** Amount in base units (bigint, or an integer string). The value depends on it: impact is included. */
  amountIn: bigint | string;
  version?: string;
  /** Pin every read to this block (default: latest, then pinned to the block it answered). */
  blockNumber?: bigint;
  /** Pin every read to the block with this hash (EIP-1898): the header is read by hash, so a
   *  reorg that replaced that block throws rpc_error instead of reading the new block at its
   *  height. With blockNumber too, the two must name the same block. */
  blockHash?: Hex;
}

/** One venue of a route hop as the Quoter answered it: its address, its kind, its share of the hop's input and its expected output. */
export interface UsdRouteLeg { pool: Address; kind: number; amountIn: bigint; out: bigint }
/** One hop of the Quoter's route for a leg: tokenIn → tokenOut over one or more pools. */
export interface UsdRouteHop { tokenIn: Address; tokenOut: Address; amountIn: bigint; out: bigint; legs: UsdRouteLeg[] }

export interface UsdLeg {
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  /** The Quoter's netOut for this leg, when it measured one. */
  out?: bigint;
  /** The Quoter's Route.expectedImpactBps for this leg, from the same previewPlan answer. */
  impactBps?: bigint;
  /** The Quoter's route for this leg, from the same previewPlan answer. */
  route?: UsdRouteHop[];
}

export interface UsdVia {
  /** token → … → dollar token. */
  path: Address[];
  status: 'measured' | 'not measured' | 'identity';
  /** Dollar-token base units, present when status is 'measured' or 'identity'. */
  usd?: bigint;
  /** Why nothing was measured (revert reason, empty route, netOut 0). */
  reason?: string;
  legs: UsdLeg[];
  /** For a two-leg via: the amount of the middle token the second leg was priced at
   *  (refX). That leg is scaled linearly from refX, so its impact is the impact at
   *  refX, not at the amount the first leg delivered. */
  scaledFrom?: bigint;
}

export interface UsdSpread { min: bigint; max: bigint; diff: bigint; bps: number }

export interface UsdValue {
  chainId: number;
  version: string;
  /** The Quoter every previewPlan of this answer went to (set by BlazePhoenix.usdValue). With
   *  remoteVersions a registry refresh can move it under the same version string. */
  quoter?: Address;
  /** "USD (via USDC)", or "USD (via USDG)" on Robinhood Chain: the dollar token is taken as 1 USD. */
  label: string;
  dollarToken: Address;
  /** null when not measured: no block held for the reads. */
  dollarDecimals: number | null;
  token: Address;
  amountIn: bigint;
  tokenDecimals: number | null;
  /** The block every read ran in (pinned by its hash); null when no block hash held through the
   *  reads in USD_SNAPSHOT_TRIES snapshots (reorgs, or a node without EIP-1898 blockHash). */
  blockNumber: bigint | null;
  /** The hash that pinned every read (EIP-1898); null when not measured. */
  blockHash: Hex | null;
  /** The timestamp (seconds) in the header of that block, the same header whose hash pinned the
   *  reads; null when not measured or when the header carried no timestamp. */
  blockTimestamp: bigint | null;
  /** Minimum over the measured vias, in dollar-token base units; null when no via measured. */
  usdValue: bigint | null;
  /** usdValue in dollar units, or 'not measured' (never "0"). */
  usd: string;
  /** The marginal price: USD per whole token at the reference size (see `reference`), 18 decimals;
   *  'not measured' when no reference rung measured or the token's decimals are unknown. The same
   *  value as marginalUnitPrice. It is no longer usdValue / amountIn, which is the average price
   *  of this amount's own quote and falls with the size of the amount. */
  unitPrice: string;
  /** USD per whole token at the reference size, 18 decimals, or 'not measured'. */
  marginalUnitPrice: string;
  /** amountIn at the marginal price, in dollar-token base units (rounded down): what the amount
   *  is worth before its own price impact. null when not measured or below one base unit. */
  marginalUsdValue: bigint | null;
  /** marginalUsdValue in dollar units, or 'not measured' (never "0"). */
  marginalUsd: string;
  /** Price impact of the amount: 1 − usdValue / (amountIn at the marginal price), in basis points,
   *  signed, truncated toward zero. Both readings are after the same protocol fee, so the fee
   *  cancels and is not subtracted. null when either side is not measured. */
  impactBps: number | null;
  /** The reference ladder the marginal price was read from; null for the dollar token itself or
   *  when no reference was read. */
  reference: UsdReference | null;
  vias: UsdVia[];
  /** Over the measured vias, when there are at least two. No threshold, no verdict. */
  spread: UsdSpread | null;
  /** The usdValue eth_calls sent, a failed one included (1 or 2 per snapshot, at most 4); the block
   *  header read and client setup (eth_chainId, registry checks) are not counted. */
  rpc: { requests: number };
  basis: string;
}

/** One leg as read from the Quoter: its netOut and hop count, or why the read failed. */
export interface UsdLegReading {
  tokenIn: Address;
  tokenOut: Address;
  amountIn: bigint;
  netOut?: bigint;
  hops?: number;
  /** Route.expectedImpactBps and the route's hops, from the same previewPlan answer (optional). */
  impactBps?: bigint;
  route?: UsdRouteHop[];
  /** Preview.canExecute from the same answer: false = the Router would not execute this leg, so it
   *  is not measured. Absent = not read (readings from before this field). */
  canExecute?: boolean;
  error?: string;
}
export interface UsdViaReading { path: Address[]; legs: UsdLegReading[] }
/** One rung of the reference ladder: the vias read at `amountIn` = the rung size. */
export interface UsdRungReading { amountIn: bigint; vias: UsdViaReading[] }

/** One rung as measured: its size, the MIN over its measured vias (null: none measured). */
export interface UsdReferenceRung { amountIn: bigint; usdValue: bigint | null; vias: UsdVia[] }
export interface UsdReference {
  rungs: UsdReferenceRung[];
  /** Index of the rung the marginal price comes from: the first that read at least
   *  USD_LADDER_STEP dollar base units, else the highest that measured; null when none did. */
  chosen: number | null;
  /** true when the chosen rung read at least USD_LADDER_STEP dollar base units. */
  final: boolean;
  /** Why there is no marginal price, when there is none. */
  reason?: string;
}

/** Everything usdFromVias needs, all of it read in the same block. */
export interface UsdReadings {
  chainId: number;
  version: string;
  dollarToken: Address;
  dollarDecimals: number;
  token: Address;
  amountIn: bigint;
  tokenDecimals: number | null;
  blockNumber: bigint;
  /** The hash that pinned the reads; omitted or null when not given. */
  blockHash?: Hex | null;
  /** The pinned header's timestamp in seconds; omitted or null when the header carried none. */
  blockTimestamp?: bigint | null;
  vias: UsdViaReading[];
  /** The reference ladder, read in the same block; its sizes must be usdReferenceSizes(tokenDecimals,
   *  amountIn) or the marginal price is not measured. */
  reference?: UsdRungReading[];
  rpcRequests: number;
}

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The vias to read for `amountIn` of `token`: direct, via WETH (unless the token is
 *  WETH), then each token the direct route touches, in route order, up to USD_MAX_VIAS. */
export function planUsdVias(token: Address, amountIn: bigint, dollar: Address, weth: Address, direct?: Route): UsdViaReading[] {
  const vias: UsdViaReading[] = [{ path: [token, dollar], legs: [{ tokenIn: token, tokenOut: dollar, amountIn }] }];
  const two = (x: Address, refX: bigint): UsdViaReading => ({
    path: [token, x, dollar],
    legs: [{ tokenIn: token, tokenOut: x, amountIn }, { tokenIn: x, tokenOut: dollar, amountIn: refX }],
  });
  if (!same(token, weth)) vias.push(two(weth, ONE_WETH));
  const seen = new Set([token, dollar, weth].map((a) => a.toLowerCase()));
  for (const hop of direct?.hops ?? []) {
    for (const x of [hop.tokenIn, hop.tokenOut]) {
      if (vias.length >= USD_MAX_VIAS) return vias;
      if (seen.has(x.toLowerCase())) continue;
      seen.add(x.toLowerCase());
      const refX = direct!.hops.find((h) => same(h.tokenIn, x))?.amountIn ?? 0n;
      if (refX > 0n) vias.push(two(x, refX));
    }
  }
  return vias;
}

/** The reference sizes for `amountIn` of a token with `tokenDecimals`: 10^dec · STEP^r / PROBE_DIVISOR
 *  for r = 0..RUNGS−1 (multiplied before dividing), each capped at amountIn, so the reference is
 *  never larger than the amount itself; sizes that round to 0 are skipped, duplicates after the cap
 *  dropped. */
export function usdReferenceSizes(tokenDecimals: number, amountIn: bigint): bigint[] {
  if (!Number.isInteger(tokenDecimals) || tokenDecimals < 0 || tokenDecimals > 255) return [];
  const out: bigint[] = [];
  for (let r = 0; r < USD_LADDER_RUNGS; r++) {
    const raw = (10n ** BigInt(tokenDecimals) * USD_LADDER_STEP ** BigInt(r)) / USD_PROBE_DIVISOR;
    if (raw <= 0n) continue;
    const size = raw < amountIn ? raw : amountIn;
    if (out.length > 0 && out[out.length - 1] === size) break;
    out.push(size);
    if (size === amountIn) break;
  }
  return out;
}

/** The vias one reference rung reads: direct, and via WETH (unless the token is WETH) with the
 *  WETH → dollar leg of the main read reused (the same 1 WETH reading). */
export function planUsdReference(token: Address, size: bigint, dollar: Address, weth: Address): UsdViaReading[] {
  const vias: UsdViaReading[] = [{ path: [token, dollar], legs: [{ tokenIn: token, tokenOut: dollar, amountIn: size }] }];
  if (!same(token, weth)) vias.push({ path: [token, weth, dollar], legs: [{ tokenIn: token, tokenOut: weth, amountIn: size }, { tokenIn: weth, tokenOut: dollar, amountIn: ONE_WETH }] });
  return vias;
}

function measure(v: UsdViaReading): UsdVia {
  const legs: UsdLeg[] = v.legs.map((l) => ({
    tokenIn: l.tokenIn, tokenOut: l.tokenOut, amountIn: l.amountIn, ...(l.netOut !== undefined ? { out: l.netOut } : {}),
    ...(l.impactBps !== undefined ? { impactBps: l.impactBps } : {}), ...(l.route !== undefined ? { route: l.route } : {}),
  }));
  const scaled = v.legs.length === 2 ? { scaledFrom: v.legs[1]!.amountIn } : {};
  const no = (reason: string): UsdVia => ({ path: v.path, status: 'not measured', reason, legs, ...scaled });
  if (v.legs.length < 1 || v.legs.length > 2) return no('a via has one or two legs');
  for (const l of v.legs) {
    if (l.error !== undefined) return no(l.error);
    if (l.canExecute === false) return no('canExecute is false: the Router would not execute this leg');
    if (l.hops === 0) return no('the Quoter found no route (0 hops)');
    if (l.netOut === undefined || l.netOut === 0n) return no('netOut is 0: no measurement, not a price of 0');
  }
  const usd = v.legs.length === 1
    ? v.legs[0]!.netOut!
    : v.legs[1]!.amountIn === 0n ? 0n : (v.legs[0]!.netOut! * v.legs[1]!.netOut!) / v.legs[1]!.amountIn;
  if (usd === 0n) return no('below one base unit of the dollar token: no measurement, not a price of 0');
  return { path: v.path, status: 'measured', usd, legs, ...scaled };
}

/** The USD value from Quoter readings (pure: no RPC). The SDK's usdValue() and the hosted
 *  decoder share it. Value = MIN over the measured vias; none measured → null, never 0. */
function checkAmount(amountIn: bigint) {
  if (amountIn <= 0n) throw new BlazeError('bad_request', 'amount must be > 0');
  if (amountIn > UINT128_MAX) throw new BlazeError('bad_request', 'amount exceeds uint128 (the Router refuses it)');
}
const symbolOf = (chainId: number) => (chainId === 4663 ? 'USDG' : 'USDC');
const basisOf = (symbol: string) => `The netOut the Quoter answers for amountIn, after the ${FEE_BPS / 100}% fee and including price impact, `
  + `with ${symbol} taken as 1 USD; the minimum over the measured vias; X→${symbol} legs priced at refX and scaled linearly.`;

/** The answer when no block hash held through the reads: no value, no block, no via; never 0. */
export function usdNotMeasured(r: { chainId: number; version: string; dollarToken: Address; token: Address; amountIn: bigint; rpcRequests: number }): UsdValue {
  checkAmount(r.amountIn);
  const symbol = symbolOf(r.chainId);
  return {
    chainId: r.chainId, version: r.version, label: `USD (via ${symbol})`, dollarToken: r.dollarToken, dollarDecimals: null,
    token: r.token, amountIn: r.amountIn, tokenDecimals: null, blockNumber: null, blockHash: null, blockTimestamp: null, usdValue: null, usd: 'not measured',
    unitPrice: 'not measured', marginalUnitPrice: 'not measured', marginalUsdValue: null, marginalUsd: 'not measured', impactBps: null, reference: null,
    vias: [], spread: null, rpc: { requests: r.rpcRequests }, basis: basisOf(symbol),
  };
}

const minOf = (xs: bigint[]) => (xs.length === 0 ? null : xs.reduce((a, b) => (b < a ? b : a)));

/** The reference ladder from its readings (pure): each rung is the MIN over its measured vias; the
 *  chosen rung is the first that read at least USD_LADDER_STEP, else the highest that measured. */
function referenceOf(r: UsdReadings): UsdReference {
  const rungs: UsdReferenceRung[] = (r.reference ?? []).map((g) => {
    const vias = g.vias.map(measure);
    return { amountIn: g.amountIn, usdValue: minOf(vias.filter((v) => v.usd !== undefined).map((v) => v.usd!)), vias };
  });
  const no = (reason: string): UsdReference => ({ rungs, chosen: null, final: false, reason });
  if (r.tokenDecimals === null) return no("the token's decimals() failed: no reference size");
  const want = usdReferenceSizes(r.tokenDecimals, r.amountIn);
  if (want.length === 0) return no('no reference size for these decimals');
  if (rungs.length !== want.length || rungs.some((g, i) => g.amountIn !== want[i]))
    return no('the reference readings are not the reference sizes for these decimals');
  // every leg that is read at the rung size must be at the rung size
  for (const g of r.reference!) for (const v of g.vias) if (v.legs.length < 1 || v.legs[0]!.amountIn !== g.amountIn || !same(v.legs[0]!.tokenIn, r.token))
    return no('a reference via is not read at its rung size');
  const fin = rungs.findIndex((g) => g.usdValue !== null && g.usdValue >= USD_LADDER_STEP);
  if (fin >= 0) return { rungs, chosen: fin, final: true };
  for (let i = rungs.length - 1; i >= 0; i--) if (rungs[i]!.usdValue !== null) return { rungs, chosen: i, final: false };
  return no('no reference rung measured');
}

export function usdFromVias(r: UsdReadings): UsdValue {
  checkAmount(r.amountIn);
  const d = r.tokenDecimals;
  if (d !== null && (!Number.isInteger(d) || d < 0 || d > 255)) throw new BlazeError('bad_request', 'tokenDecimals: an integer 0..255, or null');
  const identity = same(r.token, r.dollarToken);
  const vias: UsdVia[] = identity
    ? [{ path: [r.dollarToken], status: 'identity', usd: r.amountIn, legs: [] }]
    : r.vias.map(measure);
  const got = vias.filter((v) => v.usd !== undefined).map((v) => v.usd!);
  const usdValue = got.length === 0 ? null : got.reduce((a, b) => (b < a ? b : a));
  const max = got.length === 0 ? null : got.reduce((a, b) => (b > a ? b : a));
  const spread = usdValue !== null && max !== null && got.length >= 2
    ? { min: usdValue, max, diff: max - usdValue, bps: Number(((max - usdValue) * 10_000n) / max) }
    : null;
  // The marginal price: the reference rung's value per whole token (identity: 1).
  const reference = identity ? null : referenceOf(r);
  const ref = identity
    ? { size: r.amountIn, usd: r.amountIn }
    : reference!.chosen === null ? null : { size: reference!.rungs[reference!.chosen]!.amountIn, usd: reference!.rungs[reference!.chosen]!.usdValue! };
  const priceE18 = ref === null || r.tokenDecimals === null
    ? 0n
    : (ref.usd * 10n ** BigInt(r.tokenDecimals + 18)) / (ref.size * 10n ** BigInt(r.dollarDecimals));
  const unit = priceE18 === 0n ? 'not measured' : formatUnits(priceE18, 18);
  const mv = ref === null ? null : (r.amountIn * ref.usd) / ref.size;
  const marginalUsdValue = mv === null || mv === 0n ? null : mv;
  // impact = 1 − usdValue / (amountIn · ref.usd / ref.size), exact (no intermediate rounding)
  const impactBps = ref === null || usdValue === null
    ? null
    : Number(((r.amountIn * ref.usd - usdValue * ref.size) * 10_000n) / (r.amountIn * ref.usd));
  const symbol = symbolOf(r.chainId);
  return {
    chainId: r.chainId,
    version: r.version,
    label: `USD (via ${symbol})`,
    dollarToken: r.dollarToken,
    dollarDecimals: r.dollarDecimals,
    token: r.token,
    amountIn: r.amountIn,
    tokenDecimals: r.tokenDecimals,
    blockNumber: r.blockNumber,
    blockHash: r.blockHash ?? null,
    blockTimestamp: r.blockTimestamp ?? null,
    usdValue,
    usd: usdValue === null ? 'not measured' : formatUnits(usdValue, r.dollarDecimals),
    unitPrice: unit,
    marginalUnitPrice: unit,
    marginalUsdValue,
    marginalUsd: marginalUsdValue === null ? 'not measured' : formatUnits(marginalUsdValue, r.dollarDecimals),
    impactBps,
    reference,
    vias,
    spread,
    rpc: { requests: r.rpcRequests },
    basis: basisOf(symbol),
  };
}
