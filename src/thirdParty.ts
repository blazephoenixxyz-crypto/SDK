/**
 * Optional third-party signals: StockGuard (NAV reference for tokenized stocks) and
 * Proof of Stock (issuer-list check). Both are run by their own teams, not by BlazePhoenix.
 *
 * Laws this module keeps:
 * - Opt-in only. Nothing here runs unless you call it; `quote()` / `buildSwap()` never call it,
 *   and its result never changes a quote, a route or the Phoenix Check.
 * - Never throws. Any failure (network, timeout, HTTP status, bad JSON, unexpected shape)
 *   becomes `status: 'unavailable'`.
 * - Sends no data of yours. StockGuard gets one fixed URL (no address); Proof of Stock gets the
 *   chain name and the token address only. No wallet, amount, side or RPC (each provider still
 *   sees the IP address the request comes from, as with any HTTP request). In Node the one
 *   header is a User-Agent naming BlazePhoenix (`USER_AGENT`); in a browser no header is added
 *   (User-Agent is not CORS-safelisted and would force a preflight), the browser sends its own,
 *   and `referrerPolicy: 'no-referrer'` keeps the page URL out of the request.
 * - Copies fields one by one. Provider rows carry advice-like fields (grades, recommended
 *   actions, alert flags, on-chain breaker state); none of them is ever passed through.
 * - Redirects are refused (`redirect: 'error'`): an answer comes from the URL asked or not at all.
 * - No module state: no cache, so a failure is never remembered.
 */

import { MAX_BODY_BYTES } from './resilience.js';
import { tokenText } from './text.js';

export const THIRD_PARTY_LABEL = 'Third-party data source';
export const THIRD_PARTY_NOTE =
  'Third-party services are run by their own teams, not by BlazePhoenix. BlazePhoenix is not responsible for their data, availability or results.';

export const STOCKGUARD_BOARD_URL = 'https://stockguard.dev/api/board?client=blazephoenix';
export const PROOF_OF_STOCK_VERIFY_URL = 'https://proofofstock.com/verify';
export const THIRD_PARTY_TIMEOUT_MS = 4000;

const STOCKGUARD = { name: 'StockGuard', url: 'https://stockguard.dev' } as const;
const PROOF_OF_STOCK = { name: 'Proof of Stock', url: 'https://proofofstock.com' } as const;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
/** StockGuard publishes one board, for Base. */
const STOCKGUARD_CHAIN_ID = 8453;
/** Proof of Stock chain names, and whose list each one checks. */
const POS_CHAINS: Readonly<Record<number, { chain: string; issuer: string }>> = {
  8453: { chain: 'base', issuer: 'Coinbase' },
  4663: { chain: 'robinhood', issuer: 'Robinhood' },
};
/** Impostor kinds strong enough to report; anything else (e.g. weak_lookalike) is not_listed. */
const STRONG_IMPOSTOR_KINDS = new Set(['registry_symbol', 'issuer_name_suffix', 'registry_name']);

/** Sent from Node only, never from a browser. The version is kept equal to package.json by the tests. */
export const USER_AGENT = 'BlazePhoenix/1.10.0 (sdk)';

/** The only part of `fetch` this module uses; `init` is exactly
 *  `{ signal, redirect: 'error', referrerPolicy: 'no-referrer' }` in a browser and `{ signal, headers: { 'user-agent': USER_AGENT }, redirect: 'error' }` in Node. */
export type ThirdPartyFetch = (
  url: string,
  init: { signal: AbortSignal; headers?: Record<string, string>; redirect: 'error'; referrerPolicy?: 'no-referrer' },
) => Promise<{
  status: number;
  redirected?: boolean;
  text(): Promise<string>;
  /** A WHATWG stream (a native fetch) is read in chunks and dropped past the cap; any other body
   *  (none, or a Node Readable from node-fetch) leaves the answer to text(). */
  body?: unknown;
}>;

export interface ThirdPartyOptions {
  chainId: number;
  address: string;
  /** Defaults to `globalThis.fetch`, read at call time. */
  fetch?: ThirdPartyFetch;
  /** One deadline for the whole request, headers and body. Default 4000 ms, at most 2147483647
   *  (the timer's limit: a larger delay would fire at once). */
  timeoutMs?: number;
}

interface ProviderTag {
  label: string;
  note: string;
  provider: string;
  providerUrl: string;
}

export type NavStatus = 'ok' | 'no_nav' | 'market_closed' | 'stale' | 'unavailable' | 'unsupported_chain';

export interface NavSignal extends ProviderTag {
  status: NavStatus;
  headline: string;
  chainId: number;
  symbol: string | null;
  navUsd: number | null;
  /** StockGuard's own premium of the DEX price over NAV, in bps, as published. */
  premiumBps: number | null;
  /** StockGuard flags the NAV basis (share multiplier) as unverified. */
  basisUnverified: boolean;
  /** When StockGuard generated the board (ISO 8601), if it said. */
  checkedAt: string | null;
  providerDisclaimer: string | null;
}

export type IssuerStatus = 'listed' | 'impostor' | 'not_listed' | 'unavailable' | 'unsupported_chain';

export interface IssuerSignal extends ProviderTag {
  status: IssuerStatus;
  headline: string;
  chainId: number;
  chain: string | null;
  issuer: string | null;
  symbol: string | null;
  imitatesSymbol: string | null;
  listedAddress: string | null;
  checkedAt: string | null;
}

export interface ThirdPartySignals {
  chainId: number;
  about: string;
  stockguard: NavSignal;
  proofofstock: IssuerSignal;
}

const tag = (p: { name: string; url: string }): ProviderTag =>
  ({ label: THIRD_PARTY_LABEL, note: THIRD_PARTY_NOTE, provider: p.name, providerUrl: p.url });

const finite = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
/** Provider text as token text: visible characters on one line, at most `max` chars (64, as for a
 *  token's symbol or name). It reaches callers that may be agents, so it is never passed raw. */
const str = (v: unknown, max = 64): string | null => (typeof v === 'string' ? tokenText(v, max) : null);
/** The provider's disclaimer is prose: capped like other free text (find's error messages, 200). */
const DISCLAIMER_MAX = 200;
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Node and not a browser, decided at each call (a bundle can run in either). */
function nodeRuntime(): boolean {
  const g = globalThis as { process?: { versions?: { node?: unknown } }; document?: unknown };
  return typeof g.process?.versions?.node === 'string' && typeof g.document === 'undefined';
}

/** GET `url` and parse JSON. Returns null on any failure; never throws. */
async function getJson(url: string, o: ThirdPartyOptions): Promise<unknown> {
  const timeoutMs = Math.min(o.timeoutMs ?? THIRD_PARTY_TIMEOUT_MS, 2_147_483_647);
  const controller = new AbortController();
  type Chunks = { read(): Promise<{ done: boolean; value?: Uint8Array }>; cancel(): Promise<void> };
  // Held here so the deadline can cancel it: an injected fetch may not tie its body to the signal.
  let reader: Chunks | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reader?.cancel().catch(() => {});
      reject(new Error('timeout'));
    }, timeoutMs);
  });
  try {
    const f = o.fetch ?? (globalThis as { fetch?: ThirdPartyFetch }).fetch;
    if (typeof f !== 'function') return null;
    const body = await Promise.race([
      (async () => {
        // redirect: 'error' refuses a redirect before another host is contacted; `redirected` is the
        // backstop for an injected fetch that follows one anyway.
        const res = await f(url, nodeRuntime()
          ? { signal: controller.signal, headers: { 'user-agent': USER_AGENT }, redirect: 'error' }
          : { signal: controller.signal, redirect: 'error', referrerPolicy: 'no-referrer' });
        // Past the deadline nobody waits for this answer: never start reading its body.
        if (controller.signal.aborted) return null;
        if (res.status !== 200 || res.redirected === true) {
          // A refused answer's body is never read: abort so an open body does not hold the connection.
          controller.abort();
          return null;
        }
        // A native body is read in chunks and dropped once past the cap, before it is all buffered;
        // a transport with only text() is read whole and checked below.
        const stream = res.body as { getReader?: () => Chunks } | null | undefined;
        reader = typeof stream?.getReader === 'function' ? stream.getReader() : undefined;
        if (!reader) return res.text();
        const dec = new TextDecoder();
        let text = '';
        let bytes = 0;
        for (;;) {
          const { done, value } = await reader.read();
          text += dec.decode(value, { stream: !done });
          if (done) return text;
          bytes += value?.byteLength ?? 0;
          if (bytes > MAX_BODY_BYTES) {
            reader.cancel().catch(() => {});
            controller.abort();
            return null;
          }
        }
      })(),
      deadline,
    ]);
    if (typeof body !== 'string' || new TextEncoder().encode(body).length > MAX_BODY_BYTES) return null;
    return JSON.parse(body) as unknown;
  } catch {
    // third-party failure is never the caller's failure: report unavailable
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function navResult(
  status: NavStatus, headline: string, chainId: number,
  f: Partial<Pick<NavSignal, 'symbol' | 'navUsd' | 'premiumBps' | 'basisUnverified' | 'checkedAt' | 'providerDisclaimer'>> = {},
): NavSignal {
  return {
    ...tag(STOCKGUARD), status, headline, chainId,
    symbol: f.symbol ?? null, navUsd: f.navUsd ?? null, premiumBps: f.premiumBps ?? null,
    basisUnverified: f.basisUnverified ?? false, checkedAt: f.checkedAt ?? null,
    providerDisclaimer: f.providerDisclaimer ?? null,
  };
}

/**
 * StockGuard NAV reference for one token. Opt-in; never throws.
 *
 * Status order (each step wins over the ones after it): unsupported_chain (not Base, or not an
 * address; no request) > unavailable > no_nav (address not on the board, or no NAV published) >
 * stale (board stale) > market_closed (board closed, or US after-hours/weekend flag) >
 * stale (NAV older than 26 h) > ok.
 * The row is found by address only (case-insensitive), never by symbol.
 */
export async function stockGuardNav(o: ThirdPartyOptions): Promise<NavSignal> {
  // One snapshot: the options object is the caller's and may change while the board is read.
  const { chainId, address } = o;
  if (chainId !== STOCKGUARD_CHAIN_ID || typeof address !== 'string' || !ADDRESS.test(address)) {
    return navResult('unsupported_chain', 'No NAV reference for this chain or address', chainId);
  }
  const board = await getJson(STOCKGUARD_BOARD_URL, o);
  if (!isObject(board) || !Array.isArray(board.rows)) {
    return navResult('unavailable', 'NAV reference unavailable', chainId);
  }
  const generatedAt = finite(board.generatedAt);
  const common = {
    checkedAt: generatedAt === null ? null : safeIso(generatedAt),
    providerDisclaimer: str(board.disclaimer, DISCLAIMER_MAX),
  };
  const want = address.toLowerCase();
  const row = board.rows.find((r) => isObject(r) && typeof r.address === 'string' && r.address.toLowerCase() === want);
  if (!isObject(row)) {
    return navResult('no_nav', 'No NAV reference for this token', chainId, common);
  }
  const symbol = str(row.symbol);
  const navUsd = finite(row.navUsd);
  if (navUsd === null || navUsd <= 0) {
    return navResult('no_nav', 'No NAV reference for this token', chainId, { ...common, symbol });
  }
  const flags = Array.isArray(row.flags) ? row.flags.filter((x): x is string => typeof x === 'string') : [];
  const fields = {
    ...common, symbol, navUsd, premiumBps: finite(row.premiumBps),
    basisUnverified: flags.includes('NAV_BASIS_UNVERIFIED'),
  };
  if (board.stale === true) return navResult('stale', 'NAV reference is stale', chainId, fields);
  if (board.marketClosed === true || flags.includes('US_AFTER_HOURS_OR_WEEKEND')) {
    return navResult('market_closed', 'US market closed; the NAV reference may lag', chainId, fields);
  }
  if (flags.includes('NAV_STALE_OVER_26H')) return navResult('stale', 'NAV reference is stale', chainId, fields);
  return navResult('ok', 'NAV reference from StockGuard', chainId, fields);
}

function safeIso(ms: number): string | null {
  const d = new Date(ms);
  return Number.isFinite(d.getTime()) ? d.toISOString() : null;
}

function issuerResult(
  status: IssuerStatus, headline: string, chainId: number,
  f: Partial<Pick<IssuerSignal, 'chain' | 'issuer' | 'symbol' | 'imitatesSymbol' | 'listedAddress' | 'checkedAt'>> = {},
): IssuerSignal {
  return {
    ...tag(PROOF_OF_STOCK), status, headline, chainId,
    chain: f.chain ?? null, issuer: f.issuer ?? null, symbol: f.symbol ?? null,
    imitatesSymbol: f.imitatesSymbol ?? null, listedAddress: f.listedAddress ?? null,
    checkedAt: f.checkedAt ?? null,
  };
}

/**
 * Proof of Stock issuer-list check for one token. Opt-in; never throws.
 *
 * Status order: unsupported_chain (not Base or Robinhood Chain, or not an address; no request) >
 * unavailable (failure, `listed` not a boolean, or an answer naming another chain or address) > listed > impostor (a strong lookalike kind
 * and a symbol it imitates) > not_listed.
 */
export async function proofOfStockIssuer(o: ThirdPartyOptions): Promise<IssuerSignal> {
  // One snapshot: the request and the identity check below name the same token.
  const { chainId, address } = o;
  const pos = POS_CHAINS[chainId];
  if (!pos || typeof address !== 'string' || !ADDRESS.test(address)) {
    return issuerResult('unsupported_chain', 'No issuer check for this chain or address', chainId);
  }
  const url = `${PROOF_OF_STOCK_VERIFY_URL}?chain=${pos.chain}&address=${address.toLowerCase()}`;
  const body = await getJson(url, o);
  const base = { chain: pos.chain };
  if (!isObject(body) || typeof body.listed !== 'boolean') {
    return issuerResult('unavailable', 'Issuer check unavailable', chainId, base);
  }
  // Any verdict counts only for the token asked: the answer must name the same chain and address.
  if (body.chain !== pos.chain || typeof body.address !== 'string' || body.address.toLowerCase() !== address.toLowerCase()) {
    return issuerResult('unavailable', 'Issuer check unavailable', chainId, base);
  }
  const checkedAt = str(body.checked_at);
  if (body.listed) {
    return issuerResult('listed', `On ${pos.issuer}'s list`, chainId,
      { ...base, checkedAt, issuer: str(body.issuer), symbol: str(body.symbol) });
  }
  const imp = body.impostor;
  if (isObject(imp) && Array.isArray(imp.kinds) && imp.kinds.some((k) => typeof k === 'string' && STRONG_IMPOSTOR_KINDS.has(k))
      && typeof imp.imitates_symbol === 'string') {
    const la = typeof imp.listed_address === 'string' ? imp.listed_address : null;
    const imitates = tokenText(imp.imitates_symbol);
    return issuerResult('impostor', `Not on ${pos.issuer}'s list; resembles listed ${imitates}`, chainId, {
      ...base, checkedAt, imitatesSymbol: imitates,
      listedAddress: la !== null && ADDRESS.test(la) ? la.toLowerCase() : null,
    });
  }
  return issuerResult('not_listed', `Not on ${pos.issuer}'s list`, chainId, { ...base, checkedAt });
}

/**
 * Both signals for one token, fetched independently (one failing never affects the other).
 * Opt-in: nothing calls this for you.
 */
export async function thirdPartySignals(o: ThirdPartyOptions): Promise<ThirdPartySignals> {
  // One snapshot for both children and the aggregate: a caller's later change reaches none of them.
  // Each field is read by name, so a getter (an own or an inherited one) is honoured as in the
  // direct calls.
  const s: ThirdPartyOptions = { chainId: o.chainId, address: o.address, timeoutMs: o.timeoutMs, fetch: o.fetch };
  const [proofofstock, stockguard] = await Promise.all([proofOfStockIssuer(s), stockGuardNav(s)]);
  return {
    chainId: s.chainId,
    about: 'Extra optional checks by independent teams; they never change the quote or the Phoenix Check.',
    stockguard,
    proofofstock,
  };
}

/**
 * Gap of a price over a NAV, in bps: (price - nav) * 10000 / nav, rounded half away from zero
 * (Math.sign(x) * Math.round(Math.abs(x))), so +0.5 -> 1 and -0.5 -> -1. Computed in that order,
 * an exact half (19999 over 20000 is -0.5) stays exact; (price / nav - 1) * 10000 loses it.
 * Other BlazePhoenix clients compute and round the same way wherever (price - nav) * 10000 is
 * finite (beyond that they return null). Returns null unless both numbers are finite and
 * positive and the gap is finite; given a NavSignal, also null unless its status is 'ok' and its
 * basis is verified.
 */
export function navGapBps(priceUsd: number, nav: number | NavSignal | null): number | null {
  let navUsd: number | null;
  if (typeof nav === 'number') navUsd = nav;
  else if (nav && nav.status === 'ok' && !nav.basisUnverified) navUsd = nav.navUsd;
  else return null;
  if (navUsd === null || !Number.isFinite(navUsd) || navUsd <= 0) return null;
  if (typeof priceUsd !== 'number' || !Number.isFinite(priceUsd) || priceUsd <= 0) return null;
  const d = priceUsd - navUsd;
  // When d * 10000 alone overflows, scale both by 2^16 first: exact, so the rounding is unchanged.
  const x = Number.isFinite(d * 10_000) ? (d * 10_000) / navUsd : ((d / 65536) * 10_000) / (navUsd / 65536);
  if (!Number.isFinite(x)) return null;
  const r = Math.sign(x) * Math.round(Math.abs(x));
  return r === 0 ? 0 : r;
}
