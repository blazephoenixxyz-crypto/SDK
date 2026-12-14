// =============================================================================
//  BlazePhoenix client — quote, build, verify, simulate and execute swaps
//  DIRECTLY against the chain, through YOUR RPC. No API in the middle, no key,
//  no BlazePhoenix server in the read path.
//
//    const blaze = new BlazePhoenix({ rpc: { base: process.env.BASE_RPC_URL } });
//    const q    = await blaze.quote({ chain: 'base', tokenIn: 'WETH', tokenOut: 'USDC', amount: '1' });
//    const plan = await blaze.buildSwap({ ...req, recipient: me, from: me });
//    await blaze.execute({ wallet, plan });          // approve (if needed) → simulate → swap
//
//  On 2.x deployments the Quoter returns the preview AND the Router calldata in
//  one eth_call (previewAndEncode); the SDK decodes those bytes with the ABI and
//  verifies every field before they reach your wallet. On 1.x the SDK encodes
//  the same swapExactIn call locally from the previewed route.
// =============================================================================

import {
  BaseError, ContractFunctionRevertedError,
  decodeFunctionResult, encodeFunctionData, getAddress, parseEventLogs, type PublicClient, type WalletClient,
} from 'viem';
import {
  ERC20_ABI, QUOTER_ABI, ROUTER_ABI, SOLVER_ABI, STAKING_SOLVENCY_ABI,
} from './abis.js';
import {
  assertMinOut, encodeSwapBestExactIn, encodeSwapExactIn, encodeSwapExactInNative, minOutFor, tightenMinOut,
  verifySwapExactIn,
} from './calldata.js';
import { executionCheck, phoenixCheck, routeIsConsistent, type ExactReading } from './checks.js';
import {
  BASE_BUILDER_SUFFIX, CHAINS, FEE_BPS, NATIVE_TOKEN, resolveChain, type SupportedChainId,
} from './constants.js';
import { featuresOf, isZero, type VersionFeatures, type VersionSelector } from './deployments.js';
import { BlazeError, decodeBlazeError, decodeRevertData, isTransportError, untrustedText } from './errors.js';
import { MAX_UINT256, buildApproveTx, toBaseUnits } from './erc20.js';
import {
  Registry, type ContractOverrides, type RegistryOptions, type ResolvedDeployment,
} from './registry.js';
import { Memo } from './resilience.js';
import { RpcRouter, rpcFromEnv, type RpcConfig, type TransportOptions, scrubUrls } from './rpc.js';
import {
  ARBSYS, ARBSYS_ABI, ARBSYS_BLOCK_CHAINS, MULTICALL3, MULTICALL3_ABI, USD_SNAPSHOT_TRIES, planUsdReference, planUsdVias, usdFromVias, usdNotMeasured, usdReferenceSizes,
  type UsdLegReading, type UsdValue, type UsdValueRequest, type UsdViaReading,
} from './usd.js';
import type {
  Address, ApprovalStep, ExactQuote, Fill, Hex, Preview, Quote, QuoteRequest, Route,
  SimulationResult, SolvencyReport, SwapPlan, SwapRequest, TokenInfo, TxRequest,
} from './types.js';

export interface ClientOptions extends TransportOptions {
  /**
   * YOUR RPC — required for anything on-chain. A URL, a list of URLs (your
   * fallback order), an EIP-1193 provider (the user's wallet), a viem
   * Transport, or a per-chain map of any of those. When omitted, the
   * BLAZEPHOENIX_RPC_* environment variables are read (see rpcFromEnv).
   */
  rpc?: RpcConfig;
  /** Protocol version to use: 'latest' (default, per chain), '1', '2', '2.0.0'… */
  version?: VersionSelector;
  /** Your own contract addresses per chain — always win over the registry. */
  contracts?: ContractOverrides;
  /** Deployment registry behaviour (remote refresh on/off, URL, TTL, warnings). */
  registry?: RegistryOptions;
  /** Cross-check remote-sourced deployments on your RPC before first use (default true). */
  verifyRemoteDeployments?: boolean;
  /** Micro-cache for identical PREVIEW quotes, in ms (default 1000; 0 disables).
   *  Never applied to buildSwap — execution data is always fresh. */
  cacheTtlMs?: number;
  /** Default slippage for buildSwap in bps (default 50 = 0.5%). */
  slippageBps?: number;
  /** Default deadline horizon for buildSwap in seconds (default 120). */
  deadlineSec?: number;
  /** Max chunk for 2.x on-chain batchQuote (default 8; nodes cap eth_call gas). */
  batchChunk?: number;
  /** Append the Base Builder Code (ERC-8021 data suffix) to swaps on Base (default true).
   *  Attribution only: the Router ignores the trailing bytes. */
  attribution?: boolean;
  /** Read the Quoter's dry-run (previewPlanExact) next to every quote and swap (default true):
   *  the Phoenix Check compares it with the preview and the quote and minimum come from it. */
  executionCheck?: boolean;
}

interface Ctx {
  chainId: SupportedChainId;
  dep: ResolvedDeployment;
  features: VersionFeatures;
  client: PublicClient;
}

interface ResolvedToken { address: Address; native: boolean }

const HEX_ADDR = /^0x[0-9a-fA-F]{40}$/;
const INT = /^\d{1,78}$/;
const UINT128_MAX = (1n << 128n) - 1n;

function netExactOutput(version: string, exactOut: bigint): bigint {
  return featuresOf(version).previewAndEncode
    ? exactOut
    : exactOut - (exactOut * BigInt(FEE_BPS) + 9_999n) / 10_000n;
}

export type BatchItem =
  | { ok: true; quote: Quote }
  | { ok: false; error: { code: string; message: string } };

export interface ExecuteOptions {
  /** A viem WalletClient with an account (local key, injected wallet, …). */
  wallet: WalletClient;
  /** A plan from buildSwap — or pass `request` and the plan is built now. */
  plan?: SwapPlan;
  request?: SwapRequest;
  /** Rebuild the plan when it is older than this (default 30s). */
  maxQuoteAgeMs?: number;
  /** eth_call the swap from your account before sending (default true). */
  simulate?: boolean;
  /** Wait for receipts (default true). */
  wait?: boolean;
}

export interface ExecuteResult {
  plan: SwapPlan;
  approvalHash?: Hex;
  hash: Hex;
  status?: 'success' | 'reverted';
  /** Realised output read from the Router's Swap event (when waited). */
  amountOut?: bigint;
  blockNumber?: bigint;
}

export interface DeploymentCheck { name: string; ok: boolean; detail: string }

export interface DeploymentReport {
  ok: boolean;
  chainId: number;
  version: string;
  source: string;
  contracts: ResolvedDeployment['contracts'];
  checks: DeploymentCheck[];
}

/** EIP-1898 block parameter: one block by hash, refused if no longer canonical. */
type BlockHashPin = { blockHash: Hex; requireCanonical: true };
/** The node no longer serves the pinned block hash (a reorg), or takes no blockHash at all. */
class SnapshotGone extends Error {}

export class BlazePhoenix {
  readonly registry: Registry;
  readonly rpc: RpcRouter;
  private readonly version: VersionSelector;
  private readonly verifyRemote: boolean;
  private readonly cacheTtlMs: number;
  private readonly slippageBps: number;
  private readonly deadlineSec: number;
  private readonly attribution: boolean;
  private readonly batchChunk: number;
  private readonly execCheck: boolean;
  private readonly verified = new Map<string, Promise<void>>();
  /** This client's quote cache and in-flight reads: never shared with another client. */
  private readonly memo = new Memo();

  constructor(opts: ClientOptions = {}) {
    this.rpc = new RpcRouter(opts.rpc ?? rpcFromEnv(), opts);
    this.registry = new Registry(opts.registry, opts.contracts);
    this.version = opts.version ?? 'latest';
    this.verifyRemote = opts.verifyRemoteDeployments ?? true;
    this.cacheTtlMs = opts.cacheTtlMs ?? 1_000;
    this.slippageBps = opts.slippageBps ?? 50;
    this.deadlineSec = opts.deadlineSec ?? 120;
    this.attribution = opts.attribution ?? true;
    this.batchChunk = Math.max(1, Math.min(32, opts.batchChunk ?? 8));
    this.execCheck = opts.executionCheck ?? true;
    minOutFor(0n, this.slippageBps, 0n); // validates the default early
    checkDeadlineSec(this.deadlineSec);
  }

  // ── context ────────────────────────────────────────────────────────────────

  private async ctx(req: { chain?: string | number; version?: string }): Promise<Ctx> {
    const chainId = req.chain !== undefined ? resolveChain(req.chain) : await this.rpc.defaultChain();
    await this.registry.ready();
    const dep = this.registry.resolve(chainId, req.version ?? this.version);
    const client = await this.rpc.client(chainId);
    if (dep.source === 'remote' && this.verifyRemote) await this.ensureVerified(dep, client);
    return { chainId, dep, features: featuresOf(dep.version), client };
  }

  private ensureVerified(dep: ResolvedDeployment, client: PublicClient): Promise<void> {
    const key = `${dep.chainId}|${dep.version}|${dep.contracts.router}|${dep.contracts.quoter}`;
    let p = this.verified.get(key);
    if (!p) {
      p = this.checkDeployment(dep, client).then((r) => {
        if (!r.ok) {
          const failed = r.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`);
          throw new BlazeError('deployment_unverified',
            `registry deployment ${dep.version} on chain ${dep.chainId} failed on-chain verification — refusing to use it (${failed.join('; ')})`,
            { details: { report: r } });
        }
      });
      p.catch(() => this.verified.delete(key)); // retry next time (it may have been the node)
      this.verified.set(key, p);
    }
    return p;
  }

  /** Cross-check a deployment on YOUR RPC: code at every address and, on 2.x,
   *  VERSION() and the Hub/Solver wiring of the Quoter, Router and Solver. */
  async verifyDeployment(req: { chain?: string | number; version?: string } = {}): Promise<DeploymentReport> {
    const chainId = req.chain !== undefined ? resolveChain(req.chain) : await this.rpc.defaultChain();
    await this.registry.ready();
    const dep = this.registry.resolve(chainId, req.version ?? this.version);
    const client = await this.rpc.client(chainId);
    return this.checkDeployment(dep, client);
  }

  private async checkDeployment(dep: ResolvedDeployment, client: PublicClient): Promise<DeploymentReport> {
    const checks: DeploymentCheck[] = [];
    const c = dep.contracts;
    const named = (['core', 'hub', 'solver', 'router', 'quoter'] as const).filter((k) => !isZero(c[k]));
    const codes = await Promise.all(named.map((k) => client.getCode({ address: c[k] }).catch(() => undefined)));
    named.forEach((k, i) => {
      const code = codes[i];
      checks.push({ name: `code:${k}`, ok: !!code && code !== '0x', detail: code && code !== '0x' ? `${(code.length - 2) / 2} bytes` : 'no code at address' });
    });
    if (featuresOf(dep.version).introspection) {
      // 2.x is verified through its Hub/Solver wiring: an entry without them would skip those checks.
      if (isZero(c.hub)) checks.push({ name: 'hub', ok: false, detail: 'zero address' });
      if (isZero(c.solver)) checks.push({ name: 'solver', ok: false, detail: 'zero address' });
      const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
      const read = async <T>(fn: () => Promise<T>): Promise<T | undefined> => { try { return await fn(); } catch { return undefined; } };
      const [qv, rv, sv, qh, qs, rh, rs, sh] = await Promise.all([
        read(() => client.readContract({ address: c.quoter, abi: QUOTER_ABI, functionName: 'VERSION' })),
        read(() => client.readContract({ address: c.router, abi: ROUTER_ABI, functionName: 'VERSION' })),
        isZero(c.solver) ? undefined : read(() => client.readContract({ address: c.solver, abi: SOLVER_ABI, functionName: 'VERSION' })),
        read(() => client.readContract({ address: c.quoter, abi: QUOTER_ABI, functionName: 'hub' })),
        read(() => client.readContract({ address: c.quoter, abi: QUOTER_ABI, functionName: 'solver' })),
        read(() => client.readContract({ address: c.router, abi: ROUTER_ABI, functionName: 'hub' })),
        read(() => client.readContract({ address: c.router, abi: ROUTER_ABI, functionName: 'solver' })),
        isZero(c.solver) ? undefined : read(() => client.readContract({ address: c.solver, abi: SOLVER_ABI, functionName: 'hub' })),
      ]);
      checks.push({ name: 'quoter.VERSION', ok: qv === dep.version, detail: `${qv ?? 'unreadable'} (want ${dep.version})` });
      checks.push({ name: 'router.VERSION', ok: rv === dep.version, detail: `${rv ?? 'unreadable'} (want ${dep.version})` });
      if (!isZero(c.solver)) checks.push({ name: 'solver.VERSION', ok: sv === dep.version, detail: `${sv ?? 'unreadable'} (want ${dep.version})` });
      if (!isZero(c.hub)) {
        checks.push({ name: 'quoter.hub', ok: !!qh && eq(qh, c.hub), detail: `${qh ?? 'unreadable'}` });
        checks.push({ name: 'router.hub', ok: !!rh && eq(rh, c.hub), detail: `${rh ?? 'unreadable'}` });
        if (!isZero(c.solver)) checks.push({ name: 'solver.hub', ok: !!sh && eq(sh, c.hub), detail: `${sh ?? 'unreadable'}` });
      }
      if (!isZero(c.solver)) {
        checks.push({ name: 'quoter.solver', ok: !!qs && eq(qs, c.solver), detail: `${qs ?? 'unreadable'}` });
        checks.push({ name: 'router.solver', ok: !!rs && eq(rs, c.solver), detail: `${rs ?? 'unreadable'}` });
      }
    }
    return {
      ok: checks.every((x) => x.ok),
      chainId: dep.chainId, version: dep.version, source: dep.source, contracts: dep.contracts, checks,
    };
  }

  // ── tokens & amounts ───────────────────────────────────────────────────────

  private resolveToken(chainId: SupportedChainId, ref: string, side: 'tokenIn' | 'tokenOut' | 'token'): ResolvedToken {
    const s = (ref ?? '').trim();
    if (HEX_ADDR.test(s)) {
      const a = getAddress(s);
      if (a.toLowerCase() === NATIVE_TOKEN.toLowerCase()) return { address: CHAINS[chainId].weth, native: true };
      return { address: a, native: false };
    }
    const c = CHAINS[chainId];
    switch (s.toUpperCase()) {
      case 'ETH': return { address: c.weth, native: true };
      case 'WETH': return { address: c.weth, native: false };
      // `usdc` holds each chain's one dollar asset: USDG on Robinhood Chain, USDC
      // elsewhere. The other symbol names a different token there, so it is refused.
      case 'USDC': case 'USDG':
        if (s.toUpperCase() === (chainId === 4663 ? 'USDG' : 'USDC')) return { address: c.usdc, native: false };
        break;
      case 'BZPX':
        if (c.bzpx) return { address: c.bzpx, native: false };
        break;
      default: break;
    }
    throw new BlazeError('bad_request',
      `${side}: "${ref}" is not a 0x address or a built-in symbol (ETH, WETH, ${chainId === 4663 ? 'USDG' : 'USDC'}${c.bzpx ? ', BZPX' : ''}) on ${c.name} — pass the token address`);
  }

  // Read on every call, never remembered: a token's decimals() can change at the
  // same address (proxy upgrade, redeploy), and a remembered value would size the
  // swap in the old units.
  private async decimalsOf(client: PublicClient, t: ResolvedToken): Promise<number> {
    if (t.native) return 18;
    return Number(await client.readContract({ address: t.address, abi: ERC20_ABI, functionName: 'decimals' }));
  }

  private async amountOf(client: PublicClient, chainId: number, req: QuoteRequest, tIn: ResolvedToken): Promise<bigint> {
    let v: bigint;
    if (req.amountIn !== undefined && req.amountIn !== null && req.amountIn !== '') {
      if (typeof req.amountIn === 'bigint') v = req.amountIn;
      // A number past 2^53 has already lost digits but still prints as plain digits (until 1e21).
      else if (typeof req.amountIn === 'number' && !Number.isSafeInteger(req.amountIn)) {
        throw new BlazeError('bad_request', 'amountIn as a number must be a safe integer — pass a bigint or a decimal string');
      } else if (INT.test(String(req.amountIn).trim())) v = BigInt(String(req.amountIn).trim());
      else throw new BlazeError('bad_request', 'amountIn must be an integer in base units — use `amount` for human units ("1.5")');
      // Both spellings of the amount in one request must agree: no silent precedence.
      if (req.amount !== undefined && req.amount !== null && req.amount !== '') {
        const d = await this.decimalsOf(client, tIn).catch((e: unknown) => {
          throw new BlazeError('bad_request', 'amount and amountIn are both set and the decimals could not be read to compare them — pass only one', { cause: e });
        });
        let human: bigint;
        try { human = toBaseUnits(req.amount, d); } catch (e) { throw new BlazeError('bad_request', (e as Error).message); }
        if (human !== v) {
          throw new BlazeError('bad_request', `amount and amountIn disagree (${human} vs ${v} base units): pass only one`);
        }
      }
    } else if (req.amount !== undefined) {
      const d = await this.decimalsOf(client, tIn).catch((e: unknown) => {
        throw new BlazeError('bad_request', `could not read decimals of ${tIn.address} on your RPC — pass amountIn in base units`, { cause: e });
      });
      try { v = toBaseUnits(req.amount, d); } catch (e) { throw new BlazeError('bad_request', (e as Error).message); }
    } else {
      throw new BlazeError('bad_request', 'pass amountIn (base units) or amount (human units)');
    }
    if (v <= 0n) throw new BlazeError('bad_request', 'amount must be > 0');
    if (v > UINT128_MAX) throw new BlazeError('bad_request', 'amount exceeds uint128 (the Router refuses it)');
    return v;
  }

  private async pair(ctx: Ctx, req: QuoteRequest) {
    const tIn = this.resolveToken(ctx.chainId, req.tokenIn, 'tokenIn');
    const tOut = this.resolveToken(ctx.chainId, req.tokenOut, 'tokenOut');
    if (tIn.address.toLowerCase() === tOut.address.toLowerCase()) {
      throw new BlazeError('bad_request', tIn.native !== tOut.native
        ? 'ETH ↔ WETH is a wrap/unwrap, not a swap — use buildWrapTx / buildUnwrapTx'
        : 'tokenIn and tokenOut are the same token');
    }
    const amountIn = await this.amountOf(ctx.client, ctx.chainId, req, tIn);
    let userMinOut = 0n;
    if (req.userMinOut !== undefined && req.userMinOut !== '') {
      const s = String(req.userMinOut).trim();
      if (typeof req.userMinOut !== 'bigint' && !INT.test(s)) throw new BlazeError('bad_request', 'userMinOut must be an integer in base units');
      if (typeof req.userMinOut === 'number' && !Number.isSafeInteger(req.userMinOut)) {
        throw new BlazeError('bad_request', 'userMinOut as a number must be a safe integer — pass a bigint or a decimal string');
      }
      userMinOut = BigInt(req.userMinOut);
      assertMinOut('userMinOut', userMinOut);
    }
    return { tIn, tOut, amountIn, userMinOut };
  }

  // ── quotes ─────────────────────────────────────────────────────────────────

  /** The BlazeError for a failed read on your RPC. `details` carries what the caller must not
   *  lose (the hash of a transaction already sent). */
  private readError(e: unknown, what: string, details?: Record<string, unknown>): BlazeError {
    if (e instanceof BlazeError) return e;
    const d = details ? { details } : {};
    const revert = decodeBlazeError(e);
    if (revert) {
      return new BlazeError('no_route', `${what}: ${revert.name}(${revert.code ?? ''}) — ${revert.reason}`, { revert, cause: e, ...d });
    }
    if (isTransportError(e)) {
      return new BlazeError('rpc_error', `${what}: your RPC failed (${(e as Error)?.message?.split('\n')[0] ?? e})`, { cause: e, ...d });
    }
    const msg = (e as Error)?.message?.split('\n')[0] ?? String(e);
    if (/revert/i.test(msg)) return new BlazeError('no_route', `${what}: execution reverted`, { cause: e, ...d });
    return new BlazeError('rpc_error', `${what}: ${msg}`, { cause: e, ...d });
  }

  private wrapReadError(e: unknown, what: string, details?: Record<string, unknown>): never {
    throw this.readError(e, what, details);
  }

  private buildQuote(ctx: Ctx, tIn: ResolvedToken, tOut: ResolvedToken, amountIn: bigint, pv: Preview, fb: Route | undefined, blockNumber?: bigint, x?: ExactReading, tol = this.slippageBps): Quote {
    const execution = this.execCheck || x !== undefined ? executionCheck(pv, x, tol) : undefined;
    // The dry-run governs the quote only when it priced the preview's own path.
    const exactNet = x && !('reverted' in x) && x.samePath && x.net > 0n ? x.net : undefined;
    return {
      chainId: ctx.chainId,
      version: ctx.dep.version,
      quoter: ctx.dep.contracts.quoter,
      router: ctx.dep.contracts.router,
      deploymentSource: ctx.dep.source,
      tokenIn: tIn.address,
      tokenOut: tOut.address,
      amountIn,
      nativeIn: tIn.native,
      nativeOut: tOut.native,
      amountOut: exactNet ?? pv.netOut,
      amountOutBasis: exactNet !== undefined ? 'exact' : 'preview',
      preview: pv,
      route: pv.route,
      ...(fb ? { fallbackRoute: fb } : {}),
      checks: phoenixCheck(pv, tIn.address, tOut.address, execution),
      ...(blockNumber !== undefined ? { blockNumber } : {}),
      quotedAt: Date.now(),
    };
  }

  private async readPreview(ctx: Ctx, tIn: Address, tOut: Address, amountIn: bigint, userMinOut: bigint, blockNumber?: bigint) {
    const base = { address: ctx.dep.contracts.quoter, abi: QUOTER_ABI, ...(blockNumber !== undefined ? { blockNumber } : {}) } as const;
    try {
      const r = userMinOut > 0n
        ? await ctx.client.readContract({ ...base, functionName: 'previewPlanWithMinOut', args: [tIn, tOut, amountIn, userMinOut] })
        : await ctx.client.readContract({ ...base, functionName: 'previewPlan', args: [tIn, tOut, amountIn] });
      const [pv, fallbackRoute, hasFallback] = r as unknown as [Preview, Route, boolean];
      return { pv, fb: hasFallback ? fallbackRoute : undefined };
    } catch (e) {
      this.wrapReadError(e, 'quote');
    }
  }

  /** The dry-run of the same request. A revert is an answer (no fill); any other read error
   *  leaves it unread (undefined), never invented. */
  private async readExact(ctx: Ctx, tIn: Address, tOut: Address, amountIn: bigint, blockNumber?: bigint): Promise<RawExact | undefined> {
    try {
      const [route, out] = (await ctx.client.readContract({
        address: ctx.dep.contracts.quoter, abi: QUOTER_ABI, functionName: 'previewPlanExact',
        args: [tIn, tOut, amountIn], ...(blockNumber !== undefined ? { blockNumber } : {}),
      })) as unknown as [Route, bigint];
      if (route.hops.length === 0 || out === 0n) return { reverted: true };
      return { net: netExactOutput(ctx.dep.version, out), route };
    } catch (e) {
      if (e instanceof BaseError && e.walk((c) => c instanceof ContractFunctionRevertedError)) return { reverted: true };
      return undefined;
    }
  }

  /** The Quoter's preview, read on your RPC. Throws BlazeError('no_route') when
   *  the Solver finds no executable path. */
  async quote(req: QuoteRequest): Promise<Quote> {
    const ctx = await this.ctx(req);
    const { tIn, tOut, amountIn, userMinOut } = await this.pair(ctx, req);
    const key = `Q|${ctx.chainId}|${ctx.dep.version}|${ctx.dep.contracts.quoter}|${tIn.address}|${tIn.native}|${tOut.address}|${tOut.native}|${amountIn}|${userMinOut}|${req.blockNumber ?? ''}`;
    const cacheable = this.cacheTtlMs > 0 && req.blockNumber === undefined;
    if (cacheable) {
      const hit = this.memo.get(key, this.cacheTtlMs) as Quote | undefined;
      if (hit) return structuredClone(hit);
    }
    // Every caller gets its own copy: the cached object, shared with the in-flight callers, never leaves.
    const q = await this.memo.singleflight(key, async () => {
      // Both reads at one block: the given one, else the head read once. No head, no check: fail closed.
      let at = req.blockNumber;
      if (this.execCheck && at === undefined) {
        try { at = await ctx.client.getBlockNumber(); } catch (e) { this.wrapReadError(e, 'block number'); }
      }
      const [{ pv, fb }, x] = await Promise.all([
        this.readPreview(ctx, tIn.address, tOut.address, amountIn, userMinOut, at),
        this.execCheck ? this.readExact(ctx, tIn.address, tOut.address, amountIn, at) : Promise.resolve(undefined),
      ]);
      return this.buildQuote(ctx, tIn, tOut, amountIn, pv, fb, req.blockNumber, reading(x, pv.route));
    });
    if (cacheable) this.memo.put(key, q);
    return structuredClone(q);
  }

  /** One Multicall3.aggregate3 eth_call (every inner call allowFailure), at one block named by
   *  its hash (EIP-1898, requireCanonical). Any error of that eth_call is SnapshotGone: the node
   *  lost the block to a reorg, or takes no blockHash; never retried by number. */
  private async aggregate3(ctx: Ctx, calls: { target: Address; callData: Hex }[], at: BlockHashPin) {
    const data = encodeFunctionData({
      abi: MULTICALL3_ABI, functionName: 'aggregate3', args: [calls.map((c) => ({ ...c, allowFailure: true }))],
    });
    let raw: unknown;
    try {
      raw = await ctx.client.request({ method: 'eth_call', params: [{ to: MULTICALL3, data }, at] } as never);
    } catch {
      throw new SnapshotGone();
    }
    try {
      return decodeFunctionResult({ abi: MULTICALL3_ABI, functionName: 'aggregate3', data: (typeof raw === 'string' ? raw : '0x') as Hex });
    } catch (e) {
      this.wrapReadError(e, 'usdValue');
    }
  }

  /** The block every aggregate of one usdValue reads, from the caller's node: its number and an
   *  EIP-1898 pin by hash. A pin by number reads whatever block holds that height after a reorg,
   *  and the height check still passes. */
  private async usdSnapshot(ctx: Ctx, blockNumber?: bigint, blockHash?: Hex): Promise<{ n: bigint; ts: bigint | null; at: BlockHashPin }> {
    let h: unknown;
    try {
      h = blockHash !== undefined
        ? await ctx.client.request({ method: 'eth_getBlockByHash', params: [blockHash, false] } as never)
        : await ctx.client.request({ method: 'eth_getBlockByNumber', params: [blockNumber !== undefined ? `0x${blockNumber.toString(16)}` : 'latest', false] } as never);
    } catch (e) {
      this.wrapReadError(e, 'usdValue');
    }
    if (blockHash !== undefined && h === null) throw new BlazeError('rpc_error', `usdValue: your RPC has no block ${blockHash} (a reorg replaced it, or the node never saw it)`);
    const { number: num, hash, timestamp } = (h && typeof h === 'object' ? h : {}) as { number?: unknown; hash?: unknown; timestamp?: unknown };
    if (typeof num !== 'string' || !/^0x[0-9a-fA-F]+$/.test(num) || typeof hash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(hash))
      throw new BlazeError('rpc_error', 'usdValue: your RPC returned no block header to pin the measurement to');
    const n = BigInt(num);
    if (blockNumber !== undefined && n !== blockNumber) throw new BlazeError('rpc_error', `usdValue: your RPC answered the header of block ${n} for block ${blockNumber}`);
    if (blockHash !== undefined && hash.toLowerCase() !== blockHash) throw new BlazeError('rpc_error', `usdValue: your RPC answered the header of block ${hash} for block ${blockHash}`);
    const ts = typeof timestamp === 'string' && /^0x[0-9a-fA-F]+$/.test(timestamp) ? BigInt(timestamp) : null;
    return { n, ts, at: { blockHash: hash.toLowerCase() as Hex, requireCanonical: true } };
  }

  /** USD value of `amountIn` of `token`, measured on the Quoter only (no oracle, no API):
   *  the minimum over the direct quote to the dollar token, the quote via WETH and via each
   *  token the direct route touches. The dollar token (USDC, USDG on Robinhood Chain) is taken
   *  as 1 USD. The marginal price (unitPrice, marginalUsd, impactBps) is read on a reference ladder
   *  of small sizes (usdReferenceSizes) that needs the token's decimals, so it rides in a second
   *  eth_call. One eth_call (Multicall3) for the dollar token itself, else two (one when decimals()
   *  fails and the direct route touches no other token); both
   *  pinned to the same block HASH (EIP-1898). A reorg that drops that block restarts discovery
   *  on a new block, at most USD_SNAPSHOT_TRIES snapshots; a node that loses the block every time,
   *  or takes no blockHash, gives 'not measured' (no value, no block), never a read by number.
   *  A via that measured nothing is 'not measured', never 0. */
  async usdValue(req: UsdValueRequest): Promise<UsdValue> {
    const ctx = await this.ctx(req);
    const t = this.resolveToken(ctx.chainId, req.token, 'token');
    const amountIn = await this.amountOf(ctx.client, ctx.chainId, { tokenIn: req.token, tokenOut: req.token, amountIn: req.amountIn }, t);
    if (req.blockHash !== undefined && (typeof req.blockHash !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(req.blockHash)))
      throw new BlazeError('bad_request', 'blockHash: give a block hash, 0x and 64 hex digits');
    const pinHash = req.blockHash?.toLowerCase() as Hex | undefined;
    const { usdc: dollar, weth } = CHAINS[ctx.chainId];
    const token = t.address;
    const identity = token.toLowerCase() === dollar.toLowerCase();
    // The block the RPC tags count: block.number is the L1 block on Arbitrum chains.
    const arbBlock = ARBSYS_BLOCK_CHAINS.includes(ctx.chainId);
    const enc = {
      block: arbBlock
        ? { target: ARBSYS, callData: encodeFunctionData({ abi: ARBSYS_ABI, functionName: 'arbBlockNumber' }) }
        : { target: MULTICALL3, callData: encodeFunctionData({ abi: MULTICALL3_ABI, functionName: 'getBlockNumber' }) },
      decimals: (a: Address) => ({ target: a, callData: encodeFunctionData({ abi: ERC20_ABI, functionName: 'decimals' }) }),
      preview: (l: UsdLegReading) => ({
        target: ctx.dep.contracts.quoter,
        callData: encodeFunctionData({ abi: QUOTER_ABI, functionName: 'previewPlan', args: [l.tokenIn, l.tokenOut, l.amountIn] }),
      }),
    };
    type R = { success: boolean; returnData: Hex };
    const blockOf = (r: R, n: bigint): bigint => {
      const what = arbBlock ? 'ArbSys.arbBlockNumber' : 'Multicall3.getBlockNumber';
      if (!r.success) throw new BlazeError('rpc_error', `usdValue: ${what} failed`);
      let b: bigint;
      try {
        b = arbBlock
          ? decodeFunctionResult({ abi: ARBSYS_ABI, functionName: 'arbBlockNumber', data: r.returnData })
          : decodeFunctionResult({ abi: MULTICALL3_ABI, functionName: 'getBlockNumber', data: r.returnData });
      } catch {
        throw new BlazeError('rpc_error', `usdValue: ${what} answered no block number`);
      }
      if (b !== n) throw new BlazeError('rpc_error', `usdValue: ${what} answered block ${b} under the hash of block ${n}`);
      return b;
    };
    const decimalsOf = (r: R): number | null => {
      if (!r.success) return null;
      try { return Number(decodeFunctionResult({ abi: ERC20_ABI, functionName: 'decimals', data: r.returnData })); } catch { return null; }
    };
    const leg = (l: UsdLegReading, r: R): { reading: UsdLegReading; route?: Route } => {
      if (!r.success) {
        const d = decodeRevertData(r.returnData);
        return { reading: { ...l, error: d ? `${d.name}(${d.code ?? ''}) — ${d.reason}` : 'the Quoter reverted' } };
      }
      try {
        const [pv] = decodeFunctionResult({ abi: QUOTER_ABI, functionName: 'previewPlan', data: r.returnData }) as unknown as [Preview, Route, boolean];
        // Not the leg asked for: no measurement, no route to plan the vias from (an empty route keeps its 0-hop reason).
        if (pv.route.hops.length > 0 && !routeIsConsistent(pv.route, l.tokenIn, l.tokenOut)) return { reading: { ...l, error: 'the route does not connect the leg tokens' } };
        const route = pv.route.hops.map((h) => ({
          tokenIn: h.tokenIn, tokenOut: h.tokenOut, amountIn: h.amountIn, out: h.expectedOut,
          legs: h.legs.map((g) => ({ pool: g.pool, kind: g.kind, amountIn: g.amountIn, out: g.expectedOut })),
        }));
        return { reading: { ...l, netOut: pv.netOut, hops: pv.route.hops.length, impactBps: pv.route.expectedImpactBps, route, canExecute: pv.canExecute }, route: pv.route };
      } catch {
        return { reading: { ...l, error: 'the Quoter answer did not decode' } };
      }
    };
    let sent = 0;   // every aggregate eth_call sent, a failed one included
    // `sizes`: the reference ladder (marginal price), read in the same aggregate as the vias.
    // Each rung reads the direct leg and token → WETH; the WETH → dollar leg is the main read's.
    const read = async (vias: UsdViaReading[], at: BlockHashPin, n: bigint, sizes: bigint[] = []) => {
      const rungs = identity ? [] : sizes.map((s) => ({ amountIn: s, vias: planUsdReference(token, s, dollar, weth) }));
      const legs = identity ? [] : [...vias.flatMap((v) => v.legs), ...rungs.flatMap((g) => g.vias.map((v) => v.legs[0]!))];
      sent++;
      const res = await this.aggregate3(ctx, [enc.block, enc.decimals(token), enc.decimals(dollar), ...legs.map(enc.preview)], at);
      let i = 3;
      let route: Route | undefined; // the direct quote's route: the first leg read
      const out = vias.map((v) => ({
        path: v.path,
        legs: v.legs.map((l) => { const x = leg(l, res[i]!); if (i++ === 3) route = x.route; return x.reading; }),
      }));
      const wethLeg = out.find((v) => v.path.length === 3 && v.path[1]!.toLowerCase() === weth.toLowerCase())?.legs[1];
      const reference = rungs.map((g) => ({
        amountIn: g.amountIn,
        vias: g.vias.map((v) => ({ path: v.path, legs: [leg(v.legs[0]!, res[i++]!).reading, ...(v.legs.length === 2 ? [wethLeg ?? { ...v.legs[1]!, error: 'the WETH leg was not read' }] : [])] })),
      }));
      const dollarDecimals = decimalsOf(res[2]!);
      if (dollarDecimals === null) throw new BlazeError('rpc_error', `usdValue: decimals() of the dollar token ${dollar} failed on your RPC`);
      return { blockNumber: blockOf(res[0]!, n), tokenDecimals: decimalsOf(res[1]!), dollarDecimals, vias: out, route, reference };
    };
    const first = planUsdVias(token, amountIn, dollar, weth);
    for (let attempt = 0; attempt < USD_SNAPSHOT_TRIES; attempt++) {
      const { n, ts, at } = await this.usdSnapshot(ctx, req.blockNumber, pinHash);
      let got;
      try {
        got = await read(identity ? [] : first, at, n);
        // candidates come from this snapshot only, never from a lost one
        const all = got.route ? planUsdVias(token, amountIn, dollar, weth, got.route) : first;
        // the reference sizes need the token's decimals, read in the first aggregate: the ladder
        // rides in the second one, which reads them again in the same block
        const sizes = identity || got.tokenDecimals === null ? [] : usdReferenceSizes(got.tokenDecimals, amountIn);
        if (!identity && (all.length > first.length || sizes.length > 0)) got = await read(all, at, n, sizes);
      } catch (e) {
        if (e instanceof SnapshotGone) continue;
        throw e;
      }
      return {
        ...usdFromVias({
          chainId: ctx.chainId, version: ctx.dep.version, dollarToken: dollar, dollarDecimals: got.dollarDecimals,
          token, amountIn, tokenDecimals: got.tokenDecimals, blockNumber: got.blockNumber, blockHash: at.blockHash, blockTimestamp: ts, vias: got.vias,
          ...(got.reference && got.reference.length > 0 ? { reference: got.reference } : {}), rpcRequests: sent,
        }),
        quoter: ctx.dep.contracts.quoter,
      };
    }
    // no block hash held through every aggregate: not measured, never a value
    return { ...usdNotMeasured({ chainId: ctx.chainId, version: ctx.dep.version, dollarToken: dollar, token, amountIn, rpcRequests: sent }), quoter: ctx.dep.contracts.quoter };
  }

  /** Execution-grade re-quote (previewPlanExact): every concentrated leg is
   *  dry-run on the pool itself. Slower; derive a tight userMinOut from it. */
  async quoteExact(req: QuoteRequest): Promise<ExactQuote> {
    const ctx = await this.ctx(req);
    const { tIn, tOut, amountIn } = await this.pair(ctx, req);
    try {
      const [route, exactOut] = (await ctx.client.readContract({
        address: ctx.dep.contracts.quoter, abi: QUOTER_ABI, functionName: 'previewPlanExact',
        args: [tIn.address, tOut.address, amountIn],
        ...(req.blockNumber !== undefined ? { blockNumber: req.blockNumber } : {}),
      })) as unknown as [Route, bigint];
      // `exactOut` is NET; `quoterOut` keeps the scalar exactly as returned.
      const net = netExactOutput(ctx.dep.version, exactOut);
      return {
        chainId: ctx.chainId, version: ctx.dep.version, tokenIn: tIn.address, tokenOut: tOut.address,
        amountIn, exactOut: net, quoterOut: exactOut, route, quotedAt: Date.now(),
      };
    } catch (e) {
      this.wrapReadError(e, 'exact quote');
    }
  }

  /** Many quotes. 2.x deployments answer in chunks of on-chain batchQuote
   *  (one eth_call per chunk); anything else, or a failed chunk, falls back
   *  to individual previews. Per-item failures come back inline. */
  async quoteBatch(reqs: QuoteRequest[]): Promise<BatchItem[]> {
    const fail = (e: unknown): BatchItem => ({
      ok: false,
      error: { code: e instanceof BlazeError ? e.code : 'error', message: scrubUrls((e as Error)?.message ?? String(e)) },
    });
    const out: BatchItem[] = new Array(reqs.length);
    type Prepared = { i: number; ctx: Ctx; tIn: ResolvedToken; tOut: ResolvedToken; amountIn: bigint; userMinOut: bigint };
    const groups = new Map<string, Prepared[]>();
    const singles: number[] = [];
    await Promise.all(reqs.map(async (r, i) => {
      try {
        const ctx = await this.ctx(r);
        const p = await this.pair(ctx, r);
        if (ctx.features.batchQuote && r.blockNumber === undefined) {
          const k = `${ctx.chainId}|${ctx.dep.contracts.quoter}`;
          const g = groups.get(k) ?? [];
          g.push({ i, ctx, ...p });
          groups.set(k, g);
        } else {
          singles.push(i);
        }
      } catch (e) { out[i] = fail(e); }
    }));
    const runSingle = async (i: number) => {
      try { out[i] = { ok: true, quote: await this.quote(reqs[i]) }; } catch (e) { out[i] = fail(e); }
    };
    const tasks: Promise<void>[] = singles.map(runSingle);
    for (const g of groups.values()) {
      for (let s = 0; s < g.length; s += this.batchChunk) {
        const chunk = g.slice(s, s + this.batchChunk);
        tasks.push((async () => {
          const { ctx } = chunk[0];
          try {
            const previews = (await ctx.client.readContract({
              address: ctx.dep.contracts.quoter, abi: QUOTER_ABI, functionName: 'batchQuote',
              args: [chunk.map((p) => ({ tIn: p.tIn.address, tOut: p.tOut.address, amountIn: p.amountIn, userMinOut: p.userMinOut }))],
            })) as unknown as Preview[];
            chunk.forEach((p, j) => {
              const pv = previews[j];
              if (!pv || pv.route.hops.length === 0) {
                out[p.i] = { ok: false, error: { code: 'no_route', message: 'no executable route for this pair and size' } };
              } else {
                out[p.i] = { ok: true, quote: this.buildQuote(ctx, p.tIn, p.tOut, p.amountIn, pv, undefined) };
              }
            });
          } catch {
            await Promise.all(chunk.map((p) => runSingle(p.i)));
          }
        })());
      }
    }
    await Promise.all(tasks);
    return out;
  }

  // ── swaps ──────────────────────────────────────────────────────────────────

  /**
   * Quote and prepare the swap transaction(s): the exact calldata to send, the
   * minimum it enforces, and the approval step when one is needed. Nothing is
   * signed or sent — `execute` does that with YOUR wallet.
   */
  async buildSwap(req: SwapRequest): Promise<SwapPlan> {
    // A truthy non-boolean ("false", 1) would switch the exact path on: only a boolean says which.
    if (req?.exact != null && typeof req.exact !== 'boolean') throw new BlazeError('bad_request', 'exact must be true or false');
    const ctx = await this.ctx(req);
    const { tIn, tOut, amountIn, userMinOut } = await this.pair(ctx, req);
    if (!req.recipient || !HEX_ADDR.test(req.recipient)) throw new BlazeError('bad_request', 'recipient must be a 0x address');
    // The zero address passes HEX_ADDR, and a swap to it burns the output.
    if (/^0x0{40}$/.test(req.recipient)) throw new BlazeError('bad_request', 'recipient must not be the zero address');
    const recipient = getAddress(req.recipient);
    if (req.from !== undefined && !HEX_ADDR.test(req.from)) throw new BlazeError('bad_request', 'from must be a 0x address');
    const from = req.from ? getAddress(req.from) : undefined;
    const slippageBps = req.slippageBps ?? this.slippageBps;
    minOutFor(0n, slippageBps, 0n); // validate
    // An absolute deadline gets deadlineSec's 3600 s ceiling: a past one only reverts, a far one keeps
    // a signed swap executable for as long. One clock read for both paths.
    const now = BigInt(Math.floor(Date.now() / 1000));
    if (req.deadline != null && (typeof req.deadline !== 'bigint' || req.deadline <= now || req.deadline > now + BigInt(MAX_DEADLINE_SEC))) {
      throw new BlazeError('bad_request', `deadline must be a bigint in unix seconds within the next ${MAX_DEADLINE_SEC} s`);
    }
    const deadline = req.deadline ?? now + BigInt(checkDeadlineSec(req.deadlineSec ?? this.deadlineSec));
    const mode = req.mode ?? 'route';
    const { features } = ctx;
    const router = ctx.dep.contracts.router;

    if (tIn.native && !features.nativeEntry) {
      throw new BlazeError('unsupported_by_version',
        `native ETH input needs a 2.x Router (this deployment is ${ctx.dep.version}): wrap first with buildWrapTx(chain, amount), then swap WETH`);
    }
    if (mode === 'best' && !features.swapBest) {
      throw new BlazeError('unsupported_by_version', `mode 'best' (swapBestExactIn) needs a 2.x Router (this deployment is ${ctx.dep.version})`);
    }
    if (mode === 'best' && tIn.native) {
      throw new BlazeError('bad_request', "mode 'best' pulls an ERC-20 — use WETH as tokenIn, or mode 'route' for native ETH");
    }

    let pv: Preview;
    let fb: Route | undefined;
    let data: Hex;
    let encodedBy: SwapPlan['encodedBy'] = 'sdk';
    let entry: SwapPlan['entry'];
    let minOut: bigint;
    // exact or the execution check: both reads pinned to one block, so the dry-run prices the route
    // the calldata executes. No head, no check: fail closed.
    let at: bigint | undefined;
    if (req.exact || this.execCheck) {
      try { at = await ctx.client.getBlockNumber(); } catch (e) { this.wrapReadError(e, 'block number'); }
    }
    const pin = at !== undefined ? { blockNumber: at } : {};
    let exactOut: bigint | undefined;
    const exactRead = async (route: Route): Promise<bigint> => {
      let ex: [Route, bigint];
      try {
        ex = (await ctx.client.readContract({
          address: ctx.dep.contracts.quoter, abi: QUOTER_ABI, functionName: 'previewPlanExact',
          args: [tIn.address, tOut.address, amountIn], ...pin,
        })) as unknown as [Route, bigint];
      } catch (e) {
        this.wrapReadError(e, 'exact quote');
      }
      if (!samePath(ex[0], route)) {
        throw new BlazeError('calldata_mismatch', 'previewPlanExact priced a different route than the one to execute');
      }
      exactOut = netExactOutput(ctx.dep.version, ex[1]);
      return exactOut;
    };
    // The signed minimum: the caller's userMinOut when one is set, refused when it sits outside
    // the window this read calls plausible; otherwise the floor itself. The floor is the quote
    // net of slippageBps, never under the on-chain floor; with exact, also the exact output less
    // the margin and then slippageBps. Unlike the site's pure decode, this read ran on the
    // caller's own RPC, so without a userMinOut the floor is a sound minimum.
    // Without exact, the dry-run is still read (executionCheck): its net, on the same path,
    // replaces the preview as the quote the floor comes from (never under the on-chain floor),
    // and a dry-run with no fill or far under the preview refuses the swap.
    let xr: ExactReading | undefined;
    const settleMin = async (p: Preview): Promise<bigint> => {
      let floor = minOutFor(p.netOut, slippageBps, p.ironFloor);
      let ceil: bigint | undefined;
      if (req.exact) {
        const ex = await exactRead(p.route);
        xr = { net: ex, samePath: true };
        ceil = minOutFor(ex, EXACT_MARGIN_BPS, 0n);
        floor = maxBig(floor, minOutFor(ceil, slippageBps, 0n));
      } else if (this.execCheck) {
        xr = reading(await this.readExact(ctx, tIn.address, tOut.address, amountIn, at), p.route);
        if (xr && !('reverted' in xr) && xr.samePath && xr.net > 0n) floor = minOutFor(xr.net, slippageBps, p.ironFloor);
      }
      const xc = executionCheck(p, xr, slippageBps);
      if (xc.verdict === 'danger') {
        throw new BlazeError('execution_mismatch', xc.note, {
          details: { previewNetOut: p.netOut.toString(), exactNetOut: xc.exactNetOut?.toString(), gapBps: xc.gapBps },
        });
      }
      if (userMinOut === 0n) return floor;
      if (userMinOut < floor) {
        throw new BlazeError('min_implausible',
          `userMinOut is below ${floor} (this quote net of slippageBps): set it from a price you trust, or raise slippageBps if a lower minimum is intended`,
          { details: { userMinOut: userMinOut.toString(), floor: floor.toString() } });
      }
      if (ceil !== undefined && userMinOut > ceil && userMinOut > floor) {
        throw new BlazeError('min_above_exact',
          `userMinOut is above ${ceil} (exactOut less ${EXACT_MARGIN_BPS} bps): an honest swap at this minimum may revert`,
          { details: { userMinOut: userMinOut.toString(), ceiling: ceil.toString() } });
      }
      return userMinOut;
    };

    if (features.previewAndEncode && !tIn.native && mode === 'route') {
      // 2.x: ONE eth_call returns the preview AND the Router calldata for the route it prices.
      let call: Hex;
      try {
        const r = userMinOut > 0n
          ? await ctx.client.readContract({
            address: ctx.dep.contracts.quoter, abi: QUOTER_ABI, functionName: 'previewAndEncodeWithMinOut',
            args: [tIn.address, tOut.address, amountIn, userMinOut, recipient, deadline], ...pin,
          })
          : await ctx.client.readContract({
            address: ctx.dep.contracts.quoter, abi: QUOTER_ABI, functionName: 'previewAndEncode',
            args: [tIn.address, tOut.address, amountIn, recipient, deadline], ...pin,
          });
        [pv, call] = r as unknown as [Preview, Hex];
      } catch (e) {
        this.wrapReadError(e, 'previewAndEncode');
      }
      assertExecutable(pv, tIn.address, tOut.address, call);
      minOut = await settleMin(pv);
      verifySwapExactIn(call, {
        tokenIn: tIn.address, tokenOut: tOut.address, amountIn, recipient, deadline,
        minOutAtLeast: pv.effectiveMinOut, route: pv.route,
      });
      data = tightenMinOut(call, minOut);
      encodedBy = 'quoter';
      entry = 'swapExactIn';
    } else {
      ({ pv, fb } = await this.readPreview(ctx, tIn.address, tOut.address, amountIn, userMinOut, at));
      assertExecutable(pv, tIn.address, tOut.address);
      minOut = await settleMin(pv);
      if (mode === 'best') {
        entry = 'swapBestExactIn';
        data = encodeSwapBestExactIn(tIn.address, tOut.address, amountIn, minOut, recipient, deadline);
      } else if (tIn.native) {
        entry = 'swapExactInNative';
        data = encodeSwapExactInNative(pv.route, minOut, recipient, deadline);
      } else {
        entry = 'swapExactIn';
        data = encodeSwapExactIn(pv.route, amountIn, minOut, recipient, deadline);
      }
    }

    if (this.attribution && ctx.chainId === 8453) data = `${data}${BASE_BUILDER_SUFFIX.slice(2)}` as Hex;
    const tx: TxRequest = { chainId: ctx.chainId, to: router, data, value: tIn.native ? amountIn : 0n };

    let approval: ApprovalStep | null = null;
    if (!tIn.native) {
      const want = req.approve === 'max' ? MAX_UINT256 : amountIn;
      let current: bigint | undefined;
      if (from) {
        current = await ctx.client.readContract({
          address: tIn.address, abi: ERC20_ABI, functionName: 'allowance', args: [from, router],
        }).catch((e: unknown) => this.wrapReadError(e, 'allowance'));
      }
      if (current === undefined || current < amountIn) {
        approval = {
          token: tIn.address, spender: router, amount: want,
          ...(current !== undefined ? { current } : {}),
          tx: buildApproveTx({ chain: ctx.chainId, token: tIn.address, amount: want, spender: router }),
        };
      }
    }

    const quote = this.buildQuote(ctx, tIn, tOut, amountIn, pv, fb, undefined, xr, slippageBps);
    const plan: SwapPlan = {
      quote, entry, encodedBy, tx, recipient, minOut, deadline, slippageBps, approval,
      unwrapAfter: tOut.native,
      steps: approval ? [approval.tx, tx] : [tx],
      ...(exactOut !== undefined ? { exactOut } : {}),
    };
    if (!req.simulate) return plan;
    // The Quoter's canExecute is swap math: whether these bytes settle for the payer
    // is answered only by the Router's own call, from the payer. Asked here, it fails closed; a
    // plan that still needs its approval cannot be asked yet and carries that answer instead.
    if (!from) throw new BlazeError('bad_request', 'simulate: true needs `from` (the account that will send the swap)');
    const simulation = await this.simulate(plan, from);
    if (!simulation.ok && simulation.error?.name !== 'allowance') {
      const err = simulation.error;
      throw new BlazeError('not_executable',
        `the Router refuses these bytes from ${from}: ${err?.name ?? 'revert'}${err?.code !== undefined ? `(${err.code})` : ''} — ${err?.reason ?? 'execution reverted'}`,
        { details: { from, error: err } });
    }
    return { ...plan, simulation };
  }

  /** eth_call the swap from `from` on your RPC: the realised amountOut if it
   *  would settle now, or the decoded reason it would revert. A plan with an
   *  approval step has its allowance read now, for `from`: the plan's
   *  `approval.current` is what it was when the plan was built. */
  async simulate(plan: SwapPlan, from: Address): Promise<SimulationResult> {
    const client = await this.rpc.client(plan.tx.chainId);
    if (plan.approval) {
      const current = await client.readContract({
        address: plan.approval.token, abi: ERC20_ABI, functionName: 'allowance', args: [from, plan.approval.spender],
      }).catch((e: unknown) => this.wrapReadError(e, 'allowance'));
      if (current < plan.quote.amountIn) {
        return { ok: false, error: { contract: 'unknown', name: 'allowance', reason: 'the Router is not approved for tokenIn yet — send plan.approval.tx first' } };
      }
    }
    try {
      const { data } = await client.call({ account: from, to: plan.tx.to, data: plan.tx.data, value: plan.tx.value });
      const amountOut = data && data !== '0x'
        ? (decodeFunctionResult({ abi: ROUTER_ABI, functionName: plan.entry, data }) as bigint)
        : undefined;
      return { ok: true, ...(amountOut !== undefined ? { amountOut } : {}) };
    } catch (e) {
      if (isTransportError(e)) throw new BlazeError('rpc_error', `simulation: your RPC failed (${(e as Error)?.message?.split('\n')[0]})`, { cause: e });
      const d = decodeBlazeError(e);
      return { ok: false, error: d ?? { contract: 'unknown', name: 'revert', reason: untrustedText((e as Error)?.message?.split('\n')[0]) || 'execution reverted' } };
    }
  }

  /**
   * Execute with YOUR wallet: approve when needed (exact amount by default),
   * simulate, send the swap, and read the realised output from the receipt.
   * The SDK never holds or asks for a key — the WalletClient signs.
   */
  async execute(opts: ExecuteOptions): Promise<ExecuteResult> {
    const { wallet } = opts;
    const account = wallet.account;
    if (!account) throw new BlazeError('bad_request', 'wallet has no account — create the WalletClient with an account');
    let plan = opts.plan;
    const req = opts.request;
    const maxAge = opts.maxQuoteAgeMs ?? 30_000;
    if (!plan) {
      if (!req) throw new BlazeError('bad_request', 'execute needs a plan or a request');
      plan = await this.buildSwap({ ...req, from: req.from ?? account.address });
    } else if (Date.now() - plan.quote.quotedAt > maxAge) {
      if (!req) throw new BlazeError('bad_request', `plan is older than ${maxAge}ms — pass \`request\` so it can be rebuilt, or rebuild it yourself`);
      plan = await this.buildSwap({ ...req, from: req.from ?? account.address });
    }
    const walletChain = await wallet.getChainId();
    if (walletChain !== plan.tx.chainId) {
      throw new BlazeError('wallet_chain_mismatch', `wallet is on chain ${walletChain}, the swap is on ${plan.tx.chainId} — switch the wallet first`);
    }
    const client = await this.rpc.client(plan.tx.chainId);
    const wait = opts.wait ?? true;
    // The wallet's own chain when it has one (viem then asserts it again at
    // send time); null otherwise — we already checked the chain id above.
    const send = (tx: TxRequest) => wallet.sendTransaction({
      account, chain: wallet.chain ?? null, to: tx.to, data: tx.data, value: tx.value,
    } as never) as Promise<Hex>;

    let approvalHash: Hex | undefined;
    if (plan.approval) {
      const current = await client.readContract({
        address: plan.approval.token, abi: ERC20_ABI, functionName: 'allowance', args: [account.address, plan.approval.spender],
      }).catch((e: unknown) => this.wrapReadError(e, 'allowance'));
      if (current < plan.quote.amountIn) {
        approvalHash = await send(plan.approval.tx);
        const sentHash = approvalHash;
        const r = await client.waitForTransactionReceipt({ hash: sentHash })
          .catch((e: unknown) => this.wrapReadError(e, `approval receipt (${sentHash} was sent)`, { approvalHash: sentHash }));
        if (r.status !== 'success') throw new BlazeError('reverted', `approval transaction reverted (${approvalHash})`);
      }
      plan = { ...plan, approval: { ...plan.approval, current: plan.approval.amount } };
      // Waiting for the approval can outlast maxQuoteAgeMs: check the age again.
      if (Date.now() - plan.quote.quotedAt > maxAge) {
        if (!req) {
          throw new BlazeError('bad_request', `plan went older than ${maxAge}ms while the approval confirmed`
            + `${approvalHash ? ` (${approvalHash})` : ''} — the swap was NOT sent; rebuild the plan, or pass \`request\` so it can be rebuilt`);
        }
        plan = await this.buildSwap({ ...req, from: req.from ?? account.address });
      }
    }
    if (opts.simulate ?? true) {
      // simulate reads the allowance again: after the approval was sent, its failure still names the hash.
      const sentHash = approvalHash;
      const sim = await this.simulate(plan, account.address).catch((e: unknown) => {
        if (!sentHash) throw e;
        const be = this.readError(e, 'simulation', { approvalHash: sentHash });
        throw new BlazeError(be.code, `${be.message} (${sentHash} was sent)`,
          { details: { ...be.details, approvalHash: sentHash }, ...(be.revert ? { revert: be.revert } : {}), cause: be.cause });
      });
      if (!sim.ok) {
        throw new BlazeError('reverted', `simulation says the swap would revert: ${sim.error?.name}${sim.error?.code !== undefined ? `(${sim.error.code})` : ''} — ${sim.error?.reason}`, sim.error ? { revert: sim.error } : {});
      }
    }
    const hash = await send(plan.tx);
    if (!wait) return { plan, ...(approvalHash ? { approvalHash } : {}), hash };
    const receipt = await client.waitForTransactionReceipt({ hash })
      .catch((e: unknown) => this.wrapReadError(e, `swap receipt (${hash} was sent)`, { hash, ...(approvalHash ? { approvalHash } : {}) }));
    let amountOut: bigint | undefined;
    if (receipt.status === 'success') {
      const logs = parseEventLogs({ abi: ROUTER_ABI, logs: receipt.logs, eventName: 'Swap' })
        .filter((l) => l.address.toLowerCase() === plan!.tx.to.toLowerCase());
      if (logs.length) amountOut = (logs[logs.length - 1].args as { amountOut: bigint }).amountOut;
    }
    return {
      plan, ...(approvalHash ? { approvalHash } : {}), hash,
      status: receipt.status, blockNumber: receipt.blockNumber, ...(amountOut !== undefined ? { amountOut } : {}),
    };
  }

  // ── reads ──────────────────────────────────────────────────────────────────

  /** symbol / name / decimals, read on your RPC. */
  async tokenInfo(chain: string | number | undefined, token: string): Promise<TokenInfo> {
    const chainId = chain !== undefined ? resolveChain(chain) : await this.rpc.defaultChain();
    const client = await this.rpc.client(chainId);
    const t = this.resolveToken(chainId, token, 'tokenIn');
    if (t.native) return { chainId, address: NATIVE_TOKEN, symbol: 'ETH', name: 'Ether', decimals: 18, native: true };
    try {
      const [symbol, name, decimals] = await Promise.all([
        client.readContract({ address: t.address, abi: ERC20_ABI, functionName: 'symbol' }).catch(() => '?'),
        client.readContract({ address: t.address, abi: ERC20_ABI, functionName: 'name' }).catch(() => ''),
        this.decimalsOf(client, t),
      ]);
      return { chainId, address: t.address, symbol, name, decimals, native: false };
    } catch (e) {
      if (isTransportError(e)) this.wrapReadError(e, `decimals of ${t.address}`);
      throw new BlazeError('bad_request', `${t.address} does not answer decimals() on ${CHAINS[chainId].name} — not an ERC-20?`, { cause: e });
    }
  }

  /** The staking engine's live proof-of-solvency (Base), read on your RPC. */
  async solvency(chain: string | number = 8453): Promise<SolvencyReport> {
    const chainId = resolveChain(chain);
    const staking = CHAINS[chainId].staking;
    if (!staking) throw new BlazeError('not_deployed', `no BlazePhoenix staking engine on ${CHAINS[chainId].name}`);
    const client = await this.rpc.client(chainId);
    let blockNumber: bigint, r: unknown, isSolvent: boolean;
    try {
      blockNumber = await client.getBlockNumber();
      [r, isSolvent] = await Promise.all([
        client.readContract({ address: staking, abi: STAKING_SOLVENCY_ABI, functionName: 'solvency', blockNumber }),
        client.readContract({ address: staking, abi: STAKING_SOLVENCY_ABI, functionName: 'isSolvent', blockNumber }),
      ]);
    } catch (e) {
      throw new BlazeError('rpc_error', `solvency read failed on your RPC: ${scrubUrls(String((e as Error)?.message ?? e))}`, { cause: e });
    }
    const s = r as unknown as Omit<SolvencyReport, 'chainId' | 'staking' | 'isSolvent' | 'blockNumber'> & { solvent: boolean };
    return {
      chainId, staking, isSolvent,
      backing: s.backing, owed: s.owed, surplus: s.surplus, deficit: s.deficit,
      collateralRatioWad: s.collateralRatioWad, totalStaked: s.totalStaked, totalDebt: s.totalDebt,
      rewardReserve: s.rewardReserve, protocolReserve: s.protocolReserve,
      pendingDistribution: s.pendingDistribution, totalBadDebt: s.totalBadDebt,
      totalUncollectedInterest: s.totalUncollectedInterest, blockNumber,
    };
  }

  /** Router fills over a block range (Swap events; 2.x adds ExecutionProof).
   *  The range is read in chunks (`chunkBlocks`, default 2000) because most
   *  providers cap eth_getLogs ranges — especially on free tiers. */
  async getFills(opts: {
    chain?: string | number; version?: string; fromBlock?: bigint; toBlock?: bigint;
    lookbackBlocks?: bigint; chunkBlocks?: bigint;
  }): Promise<Fill[]> {
    const ctx = await this.ctx(opts);
    const toBlock = opts.toBlock ?? await ctx.client.getBlockNumber().catch((e: unknown) => this.wrapReadError(e, 'block number'));
    const span = opts.lookbackBlocks ?? BigInt(Math.ceil(3_600 / CHAINS[ctx.chainId].blockTime)); // ~1h
    const fromBlock = opts.fromBlock ?? (toBlock > span ? toBlock - span : 0n);
    if (fromBlock > toBlock) throw new BlazeError('bad_request', 'fromBlock is after toBlock');
    const chunk = opts.chunkBlocks && opts.chunkBlocks > 0n ? opts.chunkBlocks : 2_000n;
    const router = ctx.dep.contracts.router;
    const fills: Fill[] = [];
    for (let start = fromBlock; start <= toBlock; start += chunk) {
      const end = start + chunk - 1n > toBlock ? toBlock : start + chunk - 1n;
      const raw = await ctx.client.getLogs({ address: router, fromBlock: start, toBlock: end })
        .catch((e: unknown) => this.wrapReadError(e, `getLogs ${start}-${end}`));
      fills.push(...toFills(raw));
    }
    return fills;
  }

  /** Stream fills as they land (polling your RPC). Returns an unwatch function. */
  async watchFills(opts: { chain?: string | number; version?: string; pollMs?: number; onFill: (f: Fill) => void; onError?: (e: unknown) => void }): Promise<() => void> {
    const ctx = await this.ctx(opts);
    return ctx.client.watchEvent({
      address: ctx.dep.contracts.router,
      pollingInterval: opts.pollMs ?? 4_000,
      onError: opts.onError ? (e: Error) => opts.onError!(this.readError(e, 'watchFills')) : undefined,
      onLogs: (logs) => { for (const f of toFills(logs as never)) opts.onFill(f); },
    });
  }

  /** The chains × versions table this client sees (embedded + registry + overrides). */
  async deployments() {
    await this.registry.ready();
    return { registry: this.registry.status(), rows: this.registry.table() };
  }

  /** Which deployment a request would use right now (no RPC). */
  async resolveDeployment(req: { chain: string | number; version?: string }): Promise<ResolvedDeployment & { features: VersionFeatures }> {
    await this.registry.ready();
    const dep = this.registry.resolve(resolveChain(req.chain), req.version ?? this.version);
    return { ...dep, features: featuresOf(dep.version) };
  }
}

function toFills(raw: readonly { transactionHash: Hex | null; blockNumber: bigint | null; logIndex: number | null }[]): Fill[] {
  const parsed = parseEventLogs({ abi: ROUTER_ABI, logs: raw as never });
  const fills: Fill[] = [];
  const proofs = new Map<string, { quoted: bigint; realized: bigint; floorUsed: bigint }>();
  for (const l of parsed) {
    if (l.eventName === 'ExecutionProof') {
      const a = l.args as { quoted: bigint; realized: bigint; floorUsed: bigint };
      proofs.set(`${l.transactionHash}|${(l.logIndex ?? 0) - 1}`, { quoted: a.quoted, realized: a.realized, floorUsed: a.floorUsed });
    }
  }
  for (const l of parsed) {
    if (l.eventName !== 'Swap') continue;
    const a = l.args as { user: Address; tokenIn: Address; tokenOut: Address; amountIn: bigint; amountOut: bigint; legs: bigint };
    const proof = proofs.get(`${l.transactionHash}|${l.logIndex ?? 0}`);
    fills.push({
      txHash: l.transactionHash as Hex, blockNumber: l.blockNumber ?? 0n, logIndex: l.logIndex ?? 0,
      user: a.user, tokenIn: a.tokenIn, tokenOut: a.tokenOut, amountIn: a.amountIn, amountOut: a.amountOut, legs: a.legs,
      ...(proof ? { proof } : {}),
    });
  }
  return fills;
}

function assertExecutable(pv: Preview, tokenIn: Address, tokenOut: Address, call?: Hex): void {
  if (!pv.canExecute || (call !== undefined && (call === '0x' || call.length < 10))) {
    throw new BlazeError('not_executable',
      `the Quoter says this route cannot execute now (netOut ${pv.netOut}, effectiveMinOut ${pv.effectiveMinOut}) — `
      + 'try a smaller size, a looser userMinOut, or another pair',
      { details: { netOut: pv.netOut.toString(), effectiveMinOut: pv.effectiveMinOut.toString() } });
  }
  if (!routeIsConsistent(pv.route, tokenIn, tokenOut)) {
    throw new BlazeError('calldata_mismatch', 'the previewed route does not connect tokenIn → tokenOut — refused');
  }
}

const MAX_DEADLINE_SEC = 3_600;

function checkDeadlineSec(n: number): number {
  if (!Number.isInteger(n) || n < 10 || n > MAX_DEADLINE_SEC) {
    throw new BlazeError('bad_request', 'deadlineSec must be an integer between 10 and 3600');
  }
  return n;
}

const maxBig = (a: bigint, b: bigint) => (a > b ? a : b);

/** Safety margin applied to exact quotes: the exact-mode minimum stays at least this far under
 *  exactOut, before slippageBps (the same margin the site's decode applies). */
const EXACT_MARGIN_BPS = 50;

type RawExact = { net: bigint; route: Route } | { reverted: true };
const reading = (x: RawExact | undefined, preview: Route): ExactReading | undefined =>
  x === undefined ? undefined : 'reverted' in x ? x : { net: x.net, samePath: samePath(x.route, preview) };

/** Same pools, in the same order and direction: amounts may differ, the path may not. */
function samePath(a: Route, b: Route): boolean {
  const eqA = (x: string, y: string) => x.toLowerCase() === y.toLowerCase();
  return a.hops.length === b.hops.length && a.hops.every((h, i) => {
    const g = b.hops[i]!;
    return eqA(h.tokenIn, g.tokenIn) && eqA(h.tokenOut, g.tokenOut) && h.legs.length === g.legs.length
      && h.legs.every((l, j) => {
        const m = g.legs[j]!;
        return eqA(l.pool, m.pool) && eqA(l.hooks, m.hooks) && l.kind === m.kind && l.fee === m.fee
          && l.tickSpacing === m.tickSpacing && l.zeroForOne === m.zeroForOne && l.stable === m.stable;
      });
  });
}

// ── deep links (no RPC) ──────────────────────────────────────────────────────

export interface DeepLinkOptions {
  chain?: number | string;
  tokenIn?: string;
  tokenOut?: string;
  /** Human units for the pay field (e.g. "0.5"). */
  amount?: string;
  /** Slippage the user chose, in bps (integer 0-2500), carried as `slip` so
   *  the site signs the same tolerance the quote card showed. */
  slippageBps?: number;
  tab?: 'home' | 'swap' | 'staking' | 'airdrop' | 'api';
  baseUrl?: string;
}

/** A link that opens the site pre-filled — bot buttons, referral posts. */
export function deepLink(opts: DeepLinkOptions = {}): string {
  const base = (opts.baseUrl ?? 'https://blazephoenix.xyz').replace(/\/+$/, '');
  const sp = new URLSearchParams();
  sp.set('tab', opts.tab ?? 'swap');
  if (opts.chain !== undefined) sp.set('chain', String(resolveChain(opts.chain)));
  if (opts.tokenIn) sp.set('in', opts.tokenIn);
  if (opts.tokenOut) sp.set('out', opts.tokenOut);
  if (opts.amount) sp.set('amt', opts.amount);
  const slip = opts.slippageBps;
  if (slip !== undefined && Number.isInteger(slip) && slip >= 0 && slip <= 2500) sp.set('slip', String(slip));
  return `${base}/?${sp.toString()}`;
}

export interface PollOptions {
  /** Tick interval in ms (min 500, default 4000). */
  intervalMs?: number;
  onError?: (e: unknown) => void;
}

/** Poll a pair on your RPC; overlap-safe (a slow tick is skipped, not stacked). */
export function pollQuote(
  client: BlazePhoenix,
  req: QuoteRequest,
  onQuote: (q: Quote) => void,
  opts: PollOptions = {},
): () => void {
  const interval = Math.max(500, opts.intervalMs ?? 4_000);
  let stopped = false;
  let busy = false;
  const tick = async () => {
    if (stopped || busy) return;
    busy = true;
    try {
      const q = await client.quote(req);
      if (!stopped) onQuote(q);
    } catch (e) {
      if (!stopped) opts.onError?.(e);
    } finally {
      busy = false;
    }
  };
  void tick();
  const timer = setInterval(() => { void tick(); }, interval);
  return () => { stopped = true; clearInterval(timer); };
}
