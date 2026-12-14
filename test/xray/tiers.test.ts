// Port of deep-xray-tiers@1998a4d tiers/scan: parity of the pure pieces and decision 12 (rung by probe only).
import test from 'node:test';
import assert from 'node:assert/strict';
import { tierVerdict, classifyProbe, classifyToken, selectTier, LADDER } from '../../src/xray/tiers.js';
import { scan } from '../../src/xray/scan.js';
import { makeCtx, feeFor, laterClock } from '../../src/xray/ctx.js';

const rpcErr = (code: number, message = 'x', http?: number) => (http ? { httpStatus: http, body: { jsonrpc: '2.0', id: 1, error: { code, message } } } : { error: { code, message } });

test('tierVerdict: infimum by meet, unknown value reads WARN, inherited keys are not tiers', () => {
  assert.equal(tierVerdict({ A: 'MEASURED', C: 'CONDEMN' }).v, 'CONDEMN');
  assert.deepEqual(tierVerdict({ A: 'MEASURED', B: 'WARN' }).tiers, ['A', 'B']);
  assert.equal(tierVerdict({ A: 'toString' }).v, 'WARN');
  assert.equal(tierVerdict({ B: 'MEASURED' }).v, 'MEASURED');
  assert.equal(tierVerdict({ B: 'MEASURED' }).best, 'B');
  assert.equal(tierVerdict({}).v, 'WARN');
  assert.equal(tierVerdict(Object.create({ A: 'MEASURED' })).why, 'not measured: no tier ran');
});

test('classifyProbe: -32601 (also as HTTP 400 body) steps down; 429/5xx/transport is provider unavailable; data or code 3 is a revert', () => {
  assert.equal(classifyProbe('A', rpcErr(-32601)).cls, 'down');
  assert.equal(classifyProbe('A', rpcErr(-32601, 'the method eth_simulateV1 does not exist', 400)).cls, 'down');
  assert.equal(classifyProbe('A', { httpStatus: 429, body: { jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'x' } } }).cls, 'unavailable');
  assert.equal(classifyProbe('B', { httpStatus: 503 }).cls, 'unavailable');
  assert.equal(classifyProbe('B', { transportError: 'reset' }).cls, 'unavailable');
  assert.equal(classifyProbe('B', rpcErr(-32005)).cls, 'unavailable');
  assert.equal(classifyProbe('C', { error: { code: 3, message: 'reverted', data: '0x' } }).cls, 'reverted');
  assert.equal(classifyProbe('A', { result: [{ calls: [{ status: '0x1' }] }] }).cls, 'ok');
  assert.equal(classifyProbe('A', { result: [{ calls: [{ status: '0x0' }] }] }).cls, 'reverted');
  assert.equal(classifyProbe('A', { result: '0x' }).cls, 'down');
  assert.equal(classifyProbe('B', { result: '0x' }).cls, 'ok');
});

test('classifyToken: an HTTP 400 JSON-RPC error body keeps its JSON-RPC code; HTTP 503 is not measured by status', () => {
  assert.deepEqual([classifyToken(rpcErr(-32000, 'Out Of Gas', 400)).cls, (classifyToken(rpcErr(-32000, 'Out Of Gas', 400)) as any).code], ['not-measured', -32000]);
  assert.equal((classifyToken({ httpStatus: 503 }) as any).why, 'provider unavailable (http 503)');
  assert.equal((classifyToken({ httpStatus: 503 }) as any).code, 503);
  assert.equal(classifyToken({ result: '0x00' }).cls, 'ok');
});

test('selectTier walks the ladder only on down; unavailable stops; none left is NOT_MEASURED', () => {
  assert.deepEqual(LADDER, ['A:d4', 'A:d2', 'B', 'C']);
  assert.deepEqual(selectTier({}), { rung: 'A:d4', status: 'ask' });
  assert.deepEqual(selectTier({ 'A:d4': rpcErr(-32601) }), { rung: 'A:d2', status: 'ask' });
  assert.equal(selectTier({ 'A:d4': { httpStatus: 503 } }).why, 'provider unavailable');
  const down = Object.fromEntries(LADDER.map((r) => [r, rpcErr(-32601)]));
  assert.equal(selectTier(down).why, 'no tier answered');
  assert.deepEqual(selectTier({ 'A:d4': rpcErr(-32601), 'A:d2': rpcErr(-32601), B: { result: '0x' } }), { rung: 'B', status: 'run' });
});

const H = (k: number) => ({ number: '0x' + (100 + k).toString(16), hash: '0x' + String(k + 1).repeat(64).slice(0, 64), timestamp: '0x' + (1000 + 2 * k).toString(16),
  baseFeePerGas: '0x64', mixHash: '0x' + 'ab'.repeat(32), miner: '0x' + '11'.repeat(20), gasLimit: '0x1c9c380' });
export const BLK = { number: 100, hash: H(0).hash, timestamp: 1000n, baseFee: 100n, headers: [0, 1, 2, 3, 4, 5].map(H), gasPrice: 50n };
const IDS = { X: '0x' + '22'.repeat(20), Y: '0x' + '33'.repeat(20), F: '0x' + 'f5'.repeat(20) };
const TOKEN = '0x' + '44'.repeat(20);

test('ctx: fee covers the base fee of the pinned block, later clock from 5 real blocks, no random actors', () => {
  const f = feeFor(BLK);
  assert.ok(f.gasPrice > 100n && f.gasPrice < f.maxFee && f.maxFee >= 2n * 100n);
  assert.equal(laterClock(BLK.headers, 100).laterTime, 1008n + 200n);
  assert.throws(() => makeCtx(8453, TOKEN, BLK, { buyIn: 10n ** 15n, N: 100, mode: 'd4' }, undefined as any), /X and Y come from the caller/);
});

test('decision 12: a token-call error after a good probe never moves the rung', () => {
  const mk = (o: any = {}) => makeCtx(8453, TOKEN, BLK, { buyIn: 10n ** 15n, N: 100, mode: 'd4', ...o }, IDS);
  const g = scan(mk);
  let s = g.next(undefined as any);
  assert.equal((s.value as any)[0].method, 'eth_simulateV1');
  assert.equal(Object.hasOwn((s.value as any)[0], 'id'), false);
  s = g.next([{ result: [{ calls: [{ status: '0x1' }] }] }]);
  assert.equal(s.done, false);
  s = g.next([rpcErr(-32601, 'method not found', 400)]);
  assert.equal(s.done, true);
  const r: any = s.value;
  assert.equal(r.rung, 'A:d4');
  assert.equal(r.status, 'NOT_MEASURED');
  assert.equal(r.probes.length, 1);
});

// 6226 and 6127: what tier A and C do not measure is in their declared limits, next to every result.
// Red on 8fd5c38: TIER_LIMITS.A named neither the fixed gas of a sale nor the missing direct sale to the pair; .C not the latter.
// Mutant: drop the gas line from TIER_LIMITS.A -> red. Mutant: the line quotes a gas other than stepGas of a call -> red.
// Mutant: drop the direct-sale line from TIER_LIMITS.A or .C -> red.
test('TIER_LIMITS: tier A declares the fixed gas of a sale (stepGas parity); tiers A and C declare that no direct sale to the pair is run', async () => {
  const { TIER_LIMITS, stepGas } = await import('../../src/xray/tiers.js');
  const g = stepGas({ id: 'sell', kind: 'call' }) as bigint;
  assert.equal(typeof g, 'bigint');
  const gas = (TIER_LIMITS.A as string[]).filter((l) => /fixed gas/.test(l));
  assert.equal(gas.length, 1, 'one gas line in A');
  assert.ok(gas[0].includes(g.toLocaleString('en-US')), `the line quotes stepGas of a call (${g})`);
  assert.ok(/CONDEMN/.test(gas[0]), 'it names the verdict it errs toward');
  for (const t of ['A', 'C'] as const) {
    assert.equal((TIER_LIMITS[t] as string[]).filter((l) => /no direct sale to the pair/.test(l)).length, 1, t);
  }
  assert.ok(!(TIER_LIMITS.B as string[]).some((l) => /no direct sale to the pair/.test(l)), 'B is not given the A/C line');
});

// CodeRabbit PR 47 tiers.ts:246: -32602 is an invalid-params refusal (the Tier A probe now carries a code override),
// never an executed revert, even when the node adds `data` (null or bytes). It steps down; code 3 and other codes
// with data still stop the ladder as a revert. Red on 0cc066e (-32602 with data was 'reverted').
// Mutant M3, tiers.ts classifyProbe: drop `pe.code !== INVALID_PARAMS` -> the -32602 lines go red.
test('classifyProbe: -32602 with data is a refused parameter (down), not a revert; code 3 / -32000 with data still revert', () => {
  for (const tier of ['A', 'B', 'C']) {
    for (const data of [null, '0x', '0x08c379a0']) {
      assert.equal(classifyProbe(tier, { error: { code: -32602, message: 'invalid argument 0: code override', data } }).cls, 'down', `${tier} ${data}`);
    }
    assert.equal(classifyProbe(tier, rpcErr(-32602)).cls, 'down', `${tier} no data`);
    assert.equal(classifyProbe(tier, { error: { code: 3, message: 'execution reverted', data: '0x' } }).cls, 'reverted', `${tier} code 3`);
    assert.equal(classifyProbe(tier, { error: { code: -32000, message: 'execution reverted', data: '0x' } }).cls, 'reverted', `${tier} -32000 data`);
  }
  const refused = { error: { code: -32602, message: 'invalid argument 0: code override', data: null } };
  assert.deepEqual(selectTier({ 'A:d4': refused }), { rung: LADDER[1], status: 'ask' });
});
