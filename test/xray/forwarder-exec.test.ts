// The tier A read forwarder (tiers.ts READ_FORWARDER) EXECUTED, not only read as bytes: a small interpreter of the
// opcodes it uses runs the injected code (readerCode(F)) against stub targets. A write in the static frame halts the
// target, so the forwarder reverts with empty data and nothing is written; a read, a revert and an echo come back
// byte for byte. The oracle is the EVM rule written into the interpreter and the stubs, never the code under test.
// Anchor: the same four targets on a real EVM (anvil, once, not in the repo): writer via F reverts with data 0x, the
// reader returns 42, the reverter's 0xdeadbeef comes back, the echo is intact.
// Red on 86ff1ba (READ_FORWARDER and readerCode do not exist there).
// Mutants, each turns a case red:
//   S2 tiers.ts READ_FORWARDER: CALL (0xf1) in place of STATICCALL (0xfa);
//   S4 tiers.ts readerCode: no per-run tail (the last 20 bytes run, or two runs share one code);
//   S6 tiers.ts READ_FORWARDER: shift 0x58 in place of 0x60 (the target address is read one byte off);
//   S7 tiers.ts READ_FORWARDER: jump to 0x27 in place of the JUMPDEST at 0x28 (every successful read halts);
//   G0 tiers.ts READ_FORWARDER: RETURNDATASIZE (0x3d) in place of GAS (0x5a) before STATICCALL (the read gets 0 gas).
import test from 'node:test';
import assert from 'node:assert/strict';
import { keccak256, toHex } from 'viem';
import { runXray } from '../../src/xray/index.js';
import * as tiers from '../../src/xray/tiers.js';
import { fakeNode, TOKEN } from './fake.js';

const W256 = 1n << 256n, A160 = (1n << 160n) - 1n;
type Out = { ok: boolean; ret: Uint8Array };
type Stub = (data: Uint8Array, isStatic: boolean, sto: Map<bigint, bigint>) => Out;
type Call = { to: bigint; data: string; isStatic: boolean; gas: bigint };
/** What GAS pushes (the gas left in the frame); the forwarder must hand all of it to the target. */
const GAS_LEFT = 1_000_000n;
const HALT: Out = { ok: false, ret: new Uint8Array() };
const bytes = (h: string) => Uint8Array.from(Buffer.from(h.replace(/^0x/, ''), 'hex'));
const hx = (b: Uint8Array) => '0x' + Buffer.from(b).toString('hex');
const word = (v: bigint) => bytes(v.toString(16).padStart(64, '0'));

/**
 * Runs `code` as the top frame (not static) with `calldata`. A call to an address without a stub is a call to an
 * account without code: it succeeds with empty return data. Any opcode outside the set below throws.
 */
function exec(code: Uint8Array, calldata: Uint8Array, stubs: Map<bigint, Stub>, sto: Map<bigint, bigint>) {
  const dests = new Set<number>();
  for (let i = 0; i < code.length; i++) { if (code[i] === 0x5b) dests.add(i); if (code[i] >= 0x60 && code[i] <= 0x7f) i += code[i] - 0x5f; }
  const st: bigint[] = [], calls: Call[] = [], pcs: number[] = [];
  let mem: Uint8Array = new Uint8Array(), rd: Uint8Array = new Uint8Array();
  const pop = () => { if (st.length === 0) throw HALT; return st.pop()!; };
  const num = (v: bigint) => { if (v > 1n << 24n) throw HALT; return Number(v); }; // past this, out of gas
  const grow = (end: number) => { if (end > mem.length) { const m = new Uint8Array(Math.ceil(end / 32) * 32); m.set(mem); mem = m; } };
  const read = (off: number, n: number) => { if (n === 0) return new Uint8Array(); grow(off + n); return mem.slice(off, off + n); };
  const write = (off: number, b: Uint8Array) => { if (b.length === 0) return; grow(off + b.length); mem.set(b, off); };
  const pad = (src: Uint8Array, off: bigint, n: number) => { const o = new Uint8Array(n); for (let i = 0; i < n; i++) { const j = off + BigInt(i); if (j < BigInt(src.length)) o[i] = src[Number(j)]; } return o; };
  const call = (isStatic: boolean) => {
    const gas = pop(), to = pop() & A160; if (!isStatic) pop();
    const aOff = num(pop()), aSize = num(pop()), rOff = num(pop()), rSize = num(pop());
    const data = read(aOff, aSize);
    calls.push({ to, data: hx(data), isStatic, gas });
    const stub = stubs.get(to);
    // A target with code and no gas runs out of gas on its first opcode.
    const r = stub ? (gas === 0n ? HALT : stub(data, isStatic, sto)) : { ok: true, ret: new Uint8Array() };
    write(rOff, r.ret.slice(0, rSize));
    rd = r.ret;
    st.push(r.ok ? 1n : 0n);
  };
  try {
    for (let pc = 0; pc < code.length; pc++) {
      const op = code[pc];
      pcs.push(pc);
      if (op >= 0x60 && op <= 0x7f) { const n = op - 0x5f; st.push(BigInt(hx(pad(code, BigInt(pc + 1), n)))); pc += n; continue; }
      if (op >= 0x80 && op <= 0x8f) { const i = op - 0x7f; if (st.length < i) throw HALT; st.push(st[st.length - i]); continue; }
      if (op >= 0x90 && op <= 0x9f) { const i = op - 0x8f; if (st.length <= i) throw HALT; const t = st[st.length - 1]; st[st.length - 1] = st[st.length - 1 - i]; st[st.length - 1 - i] = t; continue; }
      switch (op) {
        case 0x00: return { ok: true, ret: new Uint8Array(), calls, pcs };
        case 0x03: { const a = pop(), b = pop(); st.push((((a - b) % W256) + W256) % W256); break; }
        case 0x1c: { const s = pop(), v = pop(); st.push(s >= 256n ? 0n : v >> s); break; }
        case 0x35: st.push(BigInt(hx(pad(calldata, pop(), 32)))); break;
        case 0x36: st.push(BigInt(calldata.length)); break;
        case 0x37: { const d = num(pop()), o = pop(), n = num(pop()); write(d, pad(calldata, o, n)); break; }
        case 0x3d: st.push(BigInt(rd.length)); break;
        case 0x3e: { const d = num(pop()), o = num(pop()), n = num(pop()); if (o + n > rd.length) throw HALT; write(d, rd.slice(o, o + n)); break; }
        case 0x57: { const d = pop(), c = pop(); if (c !== 0n) { if (d >= BigInt(code.length) || !dests.has(Number(d))) throw HALT; pc = Number(d) - 1; } break; }
        case 0x5a: st.push(GAS_LEFT); break;
        case 0x5b: break;
        case 0xf1: call(false); break;
        case 0xfa: call(true); break;
        case 0xf3: { const o = num(pop()), n = num(pop()); return { ok: true, ret: read(o, n), calls, pcs }; }
        case 0xfd: { const o = num(pop()), n = num(pop()); return { ok: false, ret: read(o, n), calls, pcs }; }
        default: throw new Error(`opcode 0x${op.toString(16)} at ${pc} is not modelled`);
      }
    }
    return { ok: true, ret: new Uint8Array(), calls, pcs };
  } catch (e) {
    if (e === HALT) return { ...HALT, calls, pcs };
    throw e;
  }
}

// Stub targets, chosen by address (never by calldata): addresses drawn from a hash, so no byte repeats across them.
const at = (label: string) => BigInt(keccak256(toHex(`forwarder-exec:${label}`))) & A160;
const addr = (a: bigint) => '0x' + a.toString(16).padStart(40, '0');
const fill = (n: number, seed: number) => Uint8Array.from({ length: n }, (_, i) => (i * 37 + seed) & 0xff);
const T = { W: at('writer'), R: at('reader'), V: at('reverter'), E: at('echo') };
const sized = { R: [0, 32, 33, 200], V: [0, 4, 100] };
const stubs = new Map<bigint, Stub>([
  // An SSTORE in a static frame is an exceptional halt of the target: no write, empty return data.
  [T.W, (_d, s, sto) => (s ? HALT : (sto.set(0n, 42n), { ok: true, ret: word(42n) }))],
  [T.R, () => ({ ok: true, ret: word(42n) })],
  [T.V, () => ({ ok: false, ret: bytes('0xdeadbeef') })],
  [T.E, (d) => ({ ok: true, ret: d })],
  ...sized.R.map((n) => [at(`reader${n}`), () => ({ ok: true, ret: fill(n, 1) })] as [bigint, Stub]),
  ...sized.V.map((n) => [at(`reverter${n}`), () => ({ ok: false, ret: fill(n, 2) })] as [bigint, Stub]),
]);
const F1 = addr(at('F1')), F2 = addr(at('F2'));
const code = (F = F1) => bytes(tiers.readerCode?.(F) ?? '0x');
/** The actor's calldata to F: the target (20 bytes), then the call for it. */
const via = (to: bigint, payload: Uint8Array, F = F1) => {
  const sto = new Map<bigint, bigint>();
  return { sto, ...exec(code(F), bytes(addr(to).slice(2) + hx(payload).slice(2)), stubs, sto) };
};
/** One call, to the target, in a static frame, with all the gas GAS pushed and the payload exactly. */
const reached = (r: { calls: Call[] }, to: bigint, payload: Uint8Array, what: string) => {
  assert.equal(r.calls.length, 1, `${what}: one call`);
  assert.equal(r.calls[0].to, to, `${what}: the call reaches the target`);
  assert.equal(r.calls[0].isStatic, true, `${what}: the call is a STATICCALL`);
  assert.equal(r.calls[0].gas, GAS_LEFT, `${what}: the call carries the gas GAS pushed`);
  assert.equal(r.calls[0].data, hx(payload), `${what}: the target receives the payload exactly`);
};
const balanceOf = bytes('0x70a08231' + '11'.repeat(20).padStart(64, '0'));

test('[forwarder exec] a target that writes: the static frame halts it, the forwarder reverts with empty data, nothing is written', () => {
  for (const p of [balanceOf, new Uint8Array()]) {
    const r = via(T.W, p);
    reached(r, T.W, p, 'writer');
    assert.equal(r.ok, false, 'the forwarder reverts');
    assert.equal(hx(r.ret), '0x', 'with empty data');
    assert.equal(r.sto.size, 0, 'no slot written');
  }
  // Control: the same stub called outside a static frame writes, so the stub itself works.
  const sto = new Map<bigint, bigint>();
  assert.equal(stubs.get(T.W)!(balanceOf, false, sto).ok, true);
  assert.equal(sto.get(0n), 42n);
});

test('[forwarder exec] a read returns the target bytes exactly, for return data of 0, 32, 33 and 200 bytes', () => {
  const r = via(T.R, balanceOf);
  reached(r, T.R, balanceOf, 'reader');
  assert.equal(r.ok, true);
  assert.equal(hx(r.ret), hx(word(42n)));
  for (const n of sized.R) {
    const q = via(at(`reader${n}`), balanceOf);
    reached(q, at(`reader${n}`), balanceOf, `reader ${n}`);
    assert.equal(q.ok, true, `reader ${n}`);
    assert.equal(hx(q.ret), hx(fill(n, 1)), `reader ${n}: the bytes`);
  }
});

test('[forwarder exec] a target that reverts: the forwarder reverts with its bytes exactly (0, 4 and 100 bytes)', () => {
  const r = via(T.V, balanceOf);
  reached(r, T.V, balanceOf, 'reverter');
  assert.equal(r.ok, false);
  assert.equal(hx(r.ret), '0xdeadbeef');
  for (const n of sized.V) {
    const q = via(at(`reverter${n}`), balanceOf);
    reached(q, at(`reverter${n}`), balanceOf, `reverter ${n}`);
    assert.equal(q.ok, false, `reverter ${n}`);
    assert.equal(hx(q.ret), hx(fill(n, 2)), `reverter ${n}: the bytes`);
  }
});

test('[forwarder exec] an echo: payloads of 0, 1, 4, 36, 37 and 1000 bytes reach the target and come back intact', () => {
  for (const p of [new Uint8Array(), Uint8Array.of(0x70), bytes('0x18160ddd'), balanceOf, Uint8Array.of(...balanceOf, 0xff), fill(1000, 3)]) {
    const r = via(T.E, p);
    reached(r, T.E, p, `echo ${p.length}`);
    assert.equal(r.ok, true, `echo ${p.length}`);
    assert.equal(hx(r.ret), hx(p), `echo ${p.length}: the bytes`);
  }
});

test('[forwarder exec] the per-run tail after RETURN is data: it is in the code, it never runs, and it changes the code', () => {
  const a = code(F1), b = code(F2);
  assert.notEqual(hx(a), hx(b), 'two runs inject two codes');
  for (const [c, F] of [[a, F1], [b, F2]] as const) {
    assert.equal(hx(c.slice(-20)), F.toLowerCase(), 'the last 20 bytes are F');
    const r = via(T.E, balanceOf, F);
    assert.equal(hx(r.ret), hx(balanceOf));
    assert.ok(Math.max(...r.pcs) < c.length - 20, `executed up to ${Math.max(...r.pcs)} of ${c.length - 20} code bytes`);
  }
  // Same transcript under both codes.
  assert.deepEqual(via(T.R, balanceOf, F1).pcs, via(T.R, balanceOf, F2).pcs);
});

test('[forwarder exec] every read of a tier A run, executed through the code it injects, reaches its target statically', async () => {
  const n = fakeNode({ taxBps: 0n });
  await runXray(n.transport, { chainId: 8453, token: TOKEN, amountIn: 10n ** 15n + 7n, maxTaxBps: 500 });
  const runs = n.reqs.filter((q: any) => q.method === 'eth_simulateV1' && q.params[0].blockStateCalls.flatMap((b: any) => b.calls).length > 1);
  let seen = 0;
  for (const q of runs) {
    const bsc = (q as any).params[0].blockStateCalls;
    const ov = bsc[0].stateOverrides;
    const F = Object.keys(ov).find((x) => typeof ov[x].code === 'string')!;
    const injected = bytes(ov[F].code);
    for (const c of bsc.flatMap((b: any) => b.calls).filter((c: any) => String(c.to).toLowerCase() === F.toLowerCase())) {
      const to = BigInt('0x' + String(c.data).slice(2, 42));
      const payload = bytes('0x' + String(c.data).slice(42));
      const r = exec(injected, bytes(c.data), new Map([[to, stubs.get(T.E)!]]), new Map());
      reached(r, to, payload, `read ${hx(payload).slice(0, 10)}`);
      assert.equal(hx(r.ret), hx(payload));
      seen++;
    }
  }
  assert.ok(seen >= 8, `reads executed: ${seen}`);
});
