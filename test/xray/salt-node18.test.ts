// CodeRabbit PR 47 index.ts:33: Node 18 (engines >=18) has no globalThis.crypto without a flag, so a run without a
// salt threw a TypeError before any RPC. Red on 0cc066e with globalThis.crypto removed.
// Mutant M2, index.ts withSalt: back to globalThis.crypto.getRandomValues -> this test goes red.
import test from 'node:test';
import assert from 'node:assert/strict';
import { xrayStart } from '../../src/xray/index.js';
import { TOKEN } from './fake.js';

test('xrayStart without a salt draws 32 random bytes with no globalThis.crypto (Node 18)', () => {
  const d = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true, writable: true });
  try {
    const s: any = xrayStart({ chainId: 8453, token: TOKEN, amountIn: 10n ** 15n, maxTaxBps: 500 } as any);
    const salt = JSON.stringify(s).match(/"salt":"(0x[0-9a-f]*)"/)?.[1];
    assert.match(String(salt), /^0x[0-9a-f]{64}$/);
  } finally { if (d) Object.defineProperty(globalThis, 'crypto', d); }
});
