// Secret canary: the whole X-Ray outcome, JSON.stringify(report) with every reason, value, note and limit (or, when no
// report is possible, the rejection with its cause chain), never holds the configured RPC key. The transport is the
// caller's and talks to a URL that carries a unique key in its userinfo, path and query; every failure it can see
// repeats that URL and the key: a network error (rejected batch, key in the message and the cause), an HTTP error
// (4xx with a JSON-RPC error body, 5xx with a text body) and a normal 200 answer whose failed calls carry the key in
// error.message and in an Error(string) revert. Each failure runs before the pin (no report: the rejection is
// checked), from the tier probes on and from the measuring rounds on (a report). Positive controls: the transport really emitted the key, and the outcome is the expected one.
//
// Green on bb2a899 (main). The report is built from fixed reasons, so no URL scrub is on this path: with scrubUrls
// (src/rpc.ts) turned into the identity this file stays green (measured); the guards are the fixed texts below.
// Mutants, each alone (measured):
//   M1 src/xray/tiers.ts classifyToken: the `node error <code>` reason also appends `: ${e.message}`
//      (red: http4xx and rpcError from the scan on);
//   M2 src/xray/index.ts runXray: the catch rethrows the transport's error instead of `transport rejected`
//      (red: the three network rows);
//   M3 src/xray/report.ts buildReport: the not-measured `sim` reason also carries the scan's raw reply (`sc.resp`)
//      (red: http4xx, http5xx and rpcError from the scan on);
//   M4 src/xray/report.ts buildReport: the `sim` values also carry the buy step (`r.buy`, with the node's errMsg and
//      revert data) (red: the normal answer with failed calls).
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { encodeErrorResult, toHex } from 'viem';
import { runXray } from '../../src/xray/index.js';
import type { Rpc } from '../../src/xray/step.js';
import { fakeNode, isProbe, TOKEN } from './fake.js';

const KEY = `canary-${randomUUID()}`;
const URL_ = `https://user:${KEY}@rpc.example/v2/${KEY}?apikey=${KEY}`;
const KEY_HEX = toHex(KEY).slice(2);
const IN = { chainId: 8453, token: TOKEN, amountIn: 10n ** 15n, maxTaxBps: 500 };
const PIN = new Set(['eth_chainId', 'eth_blockNumber', 'eth_gasPrice', 'eth_getBlockByNumber', 'eth_getCode']);

const J = (x: unknown) => JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
/** A rejection, its message and every cause below it, as text. */
function errText(e: unknown): string {
  const out: unknown[] = [];
  for (let c: any = e, i = 0; c !== undefined && c !== null && i < 8; c = c.cause, i++) out.push(c instanceof Error ? { name: c.name, message: c.message, code: (c as any).code } : c);
  return J(out);
}
function clean(text: string, what: string) {
  assert.ok(!text.includes(KEY), `${what}: the configured key reached the outcome: ${text.slice(0, 400)}`);
  assert.ok(!text.toLowerCase().includes(KEY_HEX), `${what}: the key, hex-encoded, reached the outcome`);
  assert.ok(!text.includes('rpc.example'), `${what}: the RPC URL reached the outcome`);
}

type Fail = 'network' | 'http4xx' | 'http5xx' | 'rpcError';
const failReply = (f: Exclude<Fail, 'network'>) =>
  f === 'http4xx' ? { httpStatus: 401, body: J({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: `HTTP request failed. URL: ${URL_} invalid key ${KEY}`, data: URL_ } }) }
  : f === 'http5xx' ? { httpStatus: 503, body: `Service Unavailable at ${URL_} (key ${KEY})` }
  : { jsonrpc: '2.0', id: 1, error: { code: -32000, message: `upstream ${URL_} rejected key ${KEY}`, data: { url: URL_ } } };

/** Where the failure starts: every request ('pin'), past the pin batches ('probe': the tier probes fail), or past
 *  the probes too ('scan': the probes answer and the measuring rounds fail). */
type Stage = 'pin' | 'probe' | 'scan';
const fails = (stage: Stage, r: Rpc) => stage === 'pin' || (!PIN.has(r.method) && (stage === 'probe' || !isProbe(r)));
/** The fake node behind a URL with the key: from `stage` on each request fails as `f`. `seen` counts the batches that
 *  carried the key. */
function leaky(f: Fail, stage: Stage) {
  const node = fakeNode();
  const st = { seen: 0 };
  const transport = async (b: Rpc[]) => {
    if (!b.some((r) => fails(stage, r))) return node.transport(b);
    st.seen++;
    if (f === 'network') throw new Error(`fetch failed. URL: ${URL_}`, { cause: new Error(`connect ECONNREFUSED rpc.example ${KEY}`) });
    return b.map((r) => (fails(stage, r) ? failReply(f) : node.send(r)));
  };
  return { transport: async (b: Rpc[]) => Promise.all(await transport(b)), st };
}

for (const f of ['network', 'http4xx', 'http5xx', 'rpcError'] as const) {
  test(`[canary] ${f} from the pin on: no report, and the rejection holds no key`, async () => {
    const { transport, st } = leaky(f, 'pin');
    const e = await runXray(transport, IN).then((r) => assert.fail(`expected a rejection, got ${r.verdict}`), (x) => x);
    assert.ok(st.seen > 0, 'the transport did not emit the key');
    assert.match(String(e?.message), /^pin: no result for eth_chainId$/);
    clean(errText(e), f);
  });
  for (const stage of ['probe', 'scan'] as const) {
    test(`[canary] ${f} from the ${stage} on: JSON.stringify(report) holds no key`, async () => {
      const { transport, st } = leaky(f, stage);
      const r = await runXray(transport, IN);
      assert.ok(st.seen > 0, 'the transport did not emit the key');
      assert.equal(r.verdict, 'WARN');
      assert.deepEqual(r.notMeasured, ['sim', 'quoter', 'transfer']);
      clean(J(r), `${f} from the ${stage}`);
    });
  }
}

// A normal 200 answer: eth_simulateV1 runs, and every call that fails carries the key in error.message and in an
// Error(string) revert (the node is free to say anything there). The buy reverts, so the buy is not measured (WARN).
test('[canary] normal answer with failed calls carrying the key: JSON.stringify(report) holds no key', async () => {
  const node = fakeNode({ buyRevert: true });
  const revert = encodeErrorResult({ abi: [{ type: 'error', name: 'Error', inputs: [{ name: 'm', type: 'string' }] }], errorName: 'Error', args: [`denied by ${URL_}`] });
  let seen = 0;
  const transport = async (b: Rpc[]) => (await node.transport(b)).map((rep: any, i) => {
    if (b[i].method !== 'eth_simulateV1' || !Array.isArray(rep?.result)) return rep;
    for (const blk of rep.result) for (const c of blk.calls) if (c.status === '0x0') { seen++; c.returnData = revert; c.error = { code: 3, message: `execution reverted: ${URL_}`, data: revert }; }
    return rep;
  });
  const r = await runXray(transport, IN);
  assert.ok(seen > 0, 'no failed call carried the key');
  assert.equal(r.rung, 'A:d4');
  assert.equal(r.verdict, 'WARN');
  assert.equal(r.instruments.find((i) => i.name === 'sim')?.reason, 'buy not measured');
  clean(J(r), 'normal answer');
});

test('[canary] normal answer, every call ok: MEASURED and no key', async () => {
  const r = await runXray(fakeNode().transport, IN);
  assert.equal(r.verdict, 'MEASURED');
  clean(J(r), 'normal answer');
});
