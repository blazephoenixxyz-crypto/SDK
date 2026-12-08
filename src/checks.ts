// =============================================================================
//  Phoenix Check — the deterministic verdicts every quote carries. Everything
//  is derived from the on-chain preview: no oracle, no third-party price, no
//  fabrication. Fails closed — a route that cannot execute is 'blocked'.
// =============================================================================

import type { Address, ExecutionCheck, Preview, QuoteChecks, Route, Verdict } from './types.js';

export const HARD_IMPACT_BPS = 2_000; // 20% — a bad fill
export const CAUTION_IMPACT_BPS = 200; // 2%

const RANK: Record<Verdict, number> = { ok: 0, caution: 1, danger: 2, blocked: 3 };
const worst = (...v: Verdict[]): Verdict => v.reduce((a, b) => (RANK[b] > RANK[a] ? b : a), 'ok' as Verdict);

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** A route whose first hop does not start in tokenIn, whose last hop does not
 *  end in tokenOut, or whose hops do not chain, is not the swap you asked for. */
export function routeIsConsistent(route: Route, tokenIn: Address, tokenOut: Address): boolean {
  const h = route.hops;
  if (h.length === 0) return false;
  if (!same(h[0].tokenIn, tokenIn) || !same(h[h.length - 1].tokenOut, tokenOut)) return false;
  for (let i = 1; i < h.length; i++) if (!same(h[i].tokenIn, h[i - 1].tokenOut)) return false;
  return h.every((hop) => hop.legs.length > 0);
}

/** What the dry-run (previewPlanExact) of the same request answered: its net of the protocol
 *  fee and whether it priced the preview's path, or a revert. Undefined = not read / unreadable. */
export type ExactReading = { net: bigint; samePath: boolean } | { reverted: true };

/** The preview against the dry-run. No fill in the dry-run while the preview executes, or a
 *  preview above it at or past the hard line, is danger; a gap beyond toleranceBps (your slippage)
 *  is caution. Nothing is assumed when the dry-run was not read. */
export function executionCheck(pv: Preview, x: ExactReading | undefined, toleranceBps: number): ExecutionCheck {
  if (x === undefined) {
    return {
      established: false, verdict: 'not established', toleranceBps,
      note: 'The dry-run was not read: the quote and the minimum come from the fast preview alone.',
    };
  }
  const net = 'reverted' in x ? 0n : x.net;
  const samePath = 'reverted' in x ? undefined : x.samePath;
  const gapBps = net > 0n ? Number(((pv.netOut - net) * 10_000n) / net) : undefined;
  // Thresholds compare the unrounded gap by cross-multiplication; only the reported gapBps is truncated.
  const scaledGap = (pv.netOut - net) * 10_000n;
  const above = (bps: number) => scaledGap > BigInt(bps) * net;
  const atHardLine = scaledGap >= BigInt(HARD_IMPACT_BPS) * net; // inclusive, as for the price impact
  const below = (bps: number) => scaledGap < -BigInt(bps) * net;
  const verdict: Verdict = net === 0n
    ? (pv.canExecute === true ? 'danger' : 'blocked')
    : atHardLine ? 'danger'
    : above(toleranceBps) || below(toleranceBps) ? 'caution' : 'ok';
  const note = net === 0n
    ? 'The dry-run finds no fill for this request while the preview does: do not send.'
    : above(toleranceBps)
      ? 'The preview promises more than the dry-run pays: the minimum is set from the dry-run, so the swap reverts rather than under-deliver.'
      : below(toleranceBps)
        ? 'The fast preview is conservative here (thin concentrated venue): execution pays more than it shows. The quote and the minimum use the dry-run.'
        : 'The preview and the dry-run agree within your slippage.';
  return {
    established: true, verdict, previewNetOut: pv.netOut, exactNetOut: net,
    ...(gapBps !== undefined ? { gapBps } : {}), toleranceBps,
    ...(samePath !== undefined ? { samePath } : {}),
    note: samePath === false ? `${note} The dry-run priced a different path; the minimum stays on the preview.` : note,
  };
}

export function phoenixCheck(pv: Preview, tokenIn: Address, tokenOut: Address, execution?: ExecutionCheck): QuoteChecks {
  const impactBps = Math.min(10_000, Math.max(0, Number(pv.route.expectedImpactBps) || 0));
  const impact: Verdict = impactBps >= HARD_IMPACT_BPS ? 'danger' : impactBps >= CAUTION_IMPACT_BPS ? 'caution' : 'ok';
  const consistent = routeIsConsistent(pv.route, tokenIn, tokenOut);
  const legs = pv.route.hops.reduce((n, h) => n + h.legs.length, 0);
  const xv: Verdict = execution && execution.verdict !== 'not established' ? execution.verdict : 'ok';
  // Only `true` executes: a caller-built Preview with canExecute 'false' or 1 is truthy.
  const verdict: Verdict = pv.canExecute !== true || !consistent ? 'blocked' : worst(impact, xv);
  return {
    verdict,
    priceImpact: {
      bps: impactBps,
      verdict: pv.canExecute === true ? impact : 'blocked',
      hardLineBps: HARD_IMPACT_BPS,
      cautionBps: CAUTION_IMPACT_BPS,
      note: 'Governing price impact of the on-chain route. At or above the hard line this is a bad fill.',
    },
    ironFloor: {
      enforcedOnChain: true,
      armed: pv.effectiveMinOut > 0n,
      ironFloor: pv.ironFloor,
      effectiveMinOut: pv.effectiveMinOut,
      note: 'The Router re-derives its own output floors at execution and hard-clamps them; a caller can only tighten, never relax.',
    },
    routeShape: {
      consistent,
      hops: pv.route.hops.length,
      legs,
      note: consistent
        ? 'The route starts in tokenIn, ends in tokenOut and every hop chains into the next.'
        : 'The route does not connect tokenIn to tokenOut — refused client-side.',
    },
    crossCheck: {
      basis: 'Quoter preview via eth_call on YOUR RPC',
      reproducible: true,
      note: 'Computed by the contract that settles the swap, read through your own node. Compare against an independent price source to spot depth on venues this route does not read.',
    },
    ...(execution ? { execution } : {}),
    disclaimer: 'Deterministic checks derived from on-chain state, not financial advice. "blocked" is a real answer — we fail closed rather than guess.',
  };
}
