// Many eth_calls in one: Multicall3 aggregate3 with allowFailure, in lots that bisect on error. Used
// for symbol()/name() of every indexed token and for the Hub and counter reads at the target block.
import { decodeAbiParameters, decodeFunctionResult, encodeFunctionData, parseAbi, type Address, type Hex } from 'viem';
import { skeleton, SKELETON_VERSION, tokenText } from '../../text.js';
import { Meter, MeterStop, toHex, why, type ChainRpc, type StopReason } from './rpc.js';

export const MULTICALL3: Address = '0xcA11bde05977b3631167028862bE2a173976CA11';
/** Subcalls per eth_call: 9 000 drew HTTP 413 on a measured node, 4 000 (2 000 tokens) passed. */
export const MAX_SUBCALLS = 3_000;
const SYMBOL: Hex = '0x95d89b41';
const NAME: Hex = '0x06fdde03';
const MC_ABI = parseAbi(['struct Call3 { address target; bool allowFailure; bytes callData; }', 'struct Result { bool success; bytes returnData; }', 'function aggregate3(Call3[] calls) payable returns (Result[] returnData)']);

/** The reason of a call the transport failed (every try), as opposed to a revert: the one producer of it. */
export const CALL_FAILED = 'call failed: ';
export interface Call { to: Address; data: Hex }
export type CallResult = { ok: true; data: Hex } | { ok: false; reason: string };

/** A budget stop that keeps what was read before it: `partial` is the completed prefix, in call order
 *  (callMany: the results of the calls before the lot that stopped; readTexts: the tokens both of whose
 *  reads are in it). What is not in it was not read. */
export class PartialStop<T> extends MeterStop {
  constructor(reason: StopReason, readonly partial: T) { super(reason); }
}

/** A block named by its hash too: the calls are sent with `{ blockHash, requireCanonical: true }` (EIP-1898). */
export interface BlockPin { number: number; hash: Hex }

/** The node did not serve a pinned block by its hash: a reorg replaced it, or the node takes no blockHash
 *  (EIP-1898). Nothing read under the pin in that call is handed over. */
export class PinLost extends Error {}

/** Run calls at `block`; a lot that errors is split in two until one call is left, which is tried
 *  three times and then answers its error. Under a pin, a call that failed its three tries is followed by
 *  one empty call at the same pin: if that fails too, the pin is gone and PinLost is thrown (every lot
 *  would otherwise split down to single calls, three tries each). A budget stop throws PartialStop with
 *  the results of every call before the lot it stopped in (lots run in call order, so they are a prefix). */
export async function callMany(m: Meter, rpc: ChainRpc, calls: readonly Call[], block: number | BlockPin, maxPerLot = MAX_SUBCALLS): Promise<CallResult[]> {
  // A lot of no call never advances: the loop below would spin without a request the meter could stop.
  if (!Number.isSafeInteger(maxPerLot) || maxPerLot < 1) throw new RangeError(`callMany: maxPerLot ${maxPerLot}: a positive integer`);
  const out: CallResult[] = new Array(calls.length);
  const lots: [number, number][] = [];
  for (let i = 0; i < calls.length; i += maxPerLot) lots.push([i, Math.min(calls.length, i + maxPerLot)]);
  while (lots.length) {
    const [a, b] = lots.shift()!;
    let res: CallResult[] | null = null;
    let err = '';
    for (let attempt = 0; attempt < (b - a === 1 ? 3 : 1) && res === null; attempt++) {
      try { res = await aggregate(m, rpc, calls.slice(a, b), block); } catch (e) { if (e instanceof MeterStop) throw new PartialStop(e.reason, out.slice(0, a)); err = why(e); }
    }
    if (res) { res.forEach((r, i) => { out[a + i] = r; }); continue; }
    if (b - a === 1) {
      // Probed on every failed single call, never once per batch: a pin lost later in the run must still stop it.
      if (typeof block !== 'number') {
        try { await aggregate(m, rpc, [], block); } catch (e) {
          if (e instanceof MeterStop) throw new PartialStop(e.reason, out.slice(0, a));
          throw new PinLost(`block ${block.number} ${block.hash} not served by hash (a reorg, or no EIP-1898 blockHash): ${why(e)}`);
        }
      }
      out[a] = { ok: false, reason: `${CALL_FAILED}${err}` };
      continue;
    }
    const mid = a + Math.ceil((b - a) / 2);
    lots.unshift([a, mid], [mid, b]);
  }
  return out;
}

async function aggregate(m: Meter, rpc: ChainRpc, calls: readonly Call[], block: number | BlockPin): Promise<CallResult[]> {
  const data = encodeFunctionData({ abi: MC_ABI, functionName: 'aggregate3', args: [calls.map((c) => ({ target: c.to, allowFailure: true, callData: c.data }))] });
  const at = typeof block === 'number' ? toHex(block) : { blockHash: block.hash, requireCanonical: true };
  const raw = await m.call<string>(rpc, 'eth_call', [{ to: MULTICALL3, data }, at]);
  if (typeof raw !== 'string' || raw === '0x') throw new Error('Multicall3 answered nothing (no code at this block?)');
  const res = decodeFunctionResult({ abi: MC_ABI, functionName: 'aggregate3', data: raw as Hex }) as readonly { success: boolean; returnData: Hex }[];
  if (res.length !== calls.length) throw new Error(`Multicall3 answered ${res.length} results for ${calls.length} calls`);
  return res.map((r) => (r.success ? { ok: true, data: r.returnData } : { ok: false, reason: 'reverted' }));
}

/** One 32-byte word as a number, or null (absent is not zero). */
export function wordNumber(r: CallResult | undefined): number | null {
  if (!r?.ok || !/^0x[0-9a-fA-F]{64}$/.test(r.data)) return null;
  const n = BigInt(r.data);
  return n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : null;
}
export function wordAddress(r: CallResult | undefined): Address | null {
  if (!r?.ok || !/^0x0{24}[0-9a-fA-F]{40}$/.test(r.data)) return null;
  return `0x${r.data.slice(26).toLowerCase()}` as Address;
}

/** A string the contract returned: ABI string, else a bytes32 (old tokens), else null. */
export function decodeText(r: CallResult): string | null {
  if (!r.ok) return null;
  try { return decodeAbiParameters([{ type: 'string' }], r.data)[0]; } catch { /* not an ABI string */ }
  if (/^0x[0-9a-fA-F]{64}$/.test(r.data)) {
    const bytes = Uint8Array.from(r.data.slice(2).match(/../g)!.map((h) => parseInt(h, 16)));
    let end = bytes.length;
    while (end > 0 && bytes[end - 1] === 0) end--;
    return new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, end));
  }
  return null;
}

/** What the index keeps of a token's own text: display text capped, and the skeletons it is found by. */
export interface TokenText {
  token: Address;
  status: 'READ' | 'FAILED';
  reason?: string;
  symbol: string | null;
  name: string | null;
  /** skeleton(symbol), skeleton(name): the keys a query is matched on (src/text.ts, the same rule as matchesQuery). */
  ks: string | null;
  kn: string | null;
  /** SKELETON_VERSION when ks and kn were made; absent in a reading stored before it was. */
  kv?: string;
  readAtBlock: number;
}

export function textOf(token: Address, sym: CallResult, nam: CallResult, block: number): TokenText {
  const s = decodeText(sym), n = decodeText(nam);
  const failed = !sym.ok && !nam.ok && sym.reason !== 'reverted' ? sym.reason : null;
  // A field the transport failed was not measured: the reason says so even when the other one was read.
  const cut = (r: CallResult) => !r.ok && r.reason.startsWith(CALL_FAILED);
  const reason = failed ?? (s === null && n === null || cut(sym) || cut(nam) ? `symbol: ${sym.ok ? (s === null ? 'not a string' : 'read') : sym.reason}; name: ${nam.ok ? (n === null ? 'not a string' : 'read') : nam.reason}` : undefined);
  return {
    token, status: s === null && n === null ? 'FAILED' : 'READ', ...(reason ? { reason } : {}),
    symbol: s === null ? null : tokenText(s), name: n === null ? null : tokenText(n),
    ks: s === null ? null : skeleton(s), kn: n === null ? null : skeleton(n), kv: SKELETON_VERSION, readAtBlock: block,
  };
}

/** The keys a stored reading is found by under the current table: its own when stamped with SKELETON_VERSION;
 *  else made again from its stored text, which is the text the keys were made from unless it was cut (tokenText
 *  ends it with '…'). A cut one gives null: its keys are not known, and it is read again. */
export function keysOf(x: Pick<TokenText, 'symbol' | 'name' | 'ks' | 'kn' | 'kv'>): { ks: string | null; kn: string | null } | null {
  if (x.kv === SKELETON_VERSION) return { ks: x.ks, kn: x.kn };
  if (x.symbol?.endsWith('…') || x.name?.endsWith('…')) return null;
  return { ks: x.symbol === null ? null : skeleton(x.symbol), kn: x.name === null ? null : skeleton(x.name) };
}

/** A reading where symbol() or name() never answered (the transport failed): not measured, read again
 *  until both are (a READ one keeps the other field's text meanwhile). */
export const transportFailed = (x: { status: string; reason?: string }): boolean => !!x.reason?.includes(CALL_FAILED);

/** symbol() and name() of each token at `block`, two subcalls per token. A budget stop throws PartialStop
 *  with the texts of the tokens read before it; a lost pin throws PinLost and hands over none. */
export async function readTexts(m: Meter, rpc: ChainRpc, tokens: readonly Address[], block: number | BlockPin, maxPerLot = MAX_SUBCALLS): Promise<TokenText[]> {
  // Two subcalls per token: a lot below two holds no token (rounded down to an even size, it would be zero).
  if (!(maxPerLot >= 2)) throw new RangeError(`readTexts: maxPerLot ${maxPerLot}: at least 2 (two subcalls per token)`);
  const calls: Call[] = tokens.flatMap((t) => [{ to: t, data: SYMBOL }, { to: t, data: NAME }]);
  const n = typeof block === 'number' ? block : block.number;
  let r: CallResult[];
  try { r = await callMany(m, rpc, calls, block, maxPerLot - (maxPerLot % 2)); } catch (e) {
    if (!(e instanceof PartialStop)) throw e;
    // A bisected lot can end between a token's symbol() and its name(): only a token with both reads is kept.
    const done = e.partial as CallResult[];
    throw new PartialStop(e.reason, tokens.slice(0, Math.floor(done.length / 2)).map((t, i) => textOf(t, done[2 * i], done[2 * i + 1], n)));
  }
  return tokens.map((t, i) => textOf(t, r[2 * i], r[2 * i + 1], n));
}
