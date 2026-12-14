// A ticker copied in Latin letters that are not ASCII: small capitals (U+1D18 U+1D07 for P E), IPA letters, and
// ligatures that read as two ASCII letters (U+A74F for oo). They are one script, NFKC leaves them as they are and their
// upper case is not ASCII, so before this change none of the other reasons named them and the skeleton kept them.
// Red on 86ff1ba (small capitals and ligatures not folded, IPA and stroke letters with no reason).
// Mutants, each turns a case red:
//   L1 text.ts CONFUSABLE: drop the Unicode rows that read as more than one ASCII letter (the generator's old rule);
//   L2 text.ts HAND: drop the small-capital rows;
//   L3 text.ts lookalike: drop the "Latin letters outside ASCII" reason;
//   L4 text.ts lookalike: that reason keeps the combining marks (an accented ASCII letter is reported too).
import test from 'node:test';
import assert from 'node:assert/strict';
import { lookalike, skeleton } from '../../src/text.js';

const U = (s: string) => [...s].map((c) => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`).join(' ');
const SMALL_CAPS = 'ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘꞯʀꜱᴛᴜᴠᴡʏᴢ';

test('[lookalike] small capitals read as the capital they copy: skeleton and reason', () => {
  // Unicode names LATIN LETTER SMALL CAPITAL A..Z (no X), in alphabet order.
  assert.equal(skeleton(SMALL_CAPS), 'ABCDEFGHIJKLMNOPQRSTUVWYZ');
  const r = lookalike('ᴘᴇᴘᴇ');
  assert.equal(r.skeleton, 'PEPE');
  assert.deepEqual(r.reasons, [`confusable letters: ${U('ᴘᴇᴘᴇ')} look like ASCII PEPE`]);
});

test('[lookalike] ligatures read as their two ASCII letters (the Unicode rows with a sequence target)', () => {
  assert.equal(skeleton('Bꝏk'), 'BOOK');
  assert.equal(skeleton('ÆTHER'), 'AETHER');
  assert.equal(skeleton('œ'), 'OE');
  assert.deepEqual(lookalike('Bꝏk').reasons, ['confusable letters: U+A74F look like ASCII oo']);
});

test('[lookalike] IPA and stroke letters with no table row are named; accented ASCII letters are not', () => {
  for (const ch of 'ɐɒɓɔɗɦɨɾʃʈʉʊʌʍøłđħ') {
    const r = lookalike(`T${ch}KEN`);
    assert.deepEqual(r.reasons, [`Latin letters outside ASCII: ${U(ch)} are not an ASCII letter with accents`], U(ch));
  }
  for (const s of ['été', 'España', 'München', 'Garçon', 'ơn', 'PEPE']) assert.deepEqual(lookalike(s).reasons, [], s);
});

test('[lookalike] the sweep: every Latin letter above ASCII has a reason unless it is an ASCII letter with accents', () => {
  const missed: string[] = [];
  for (let cp = 0x80; cp <= 0x10ffff; cp++) {
    if (cp >= 0xd800 && cp <= 0xdfff) continue;
    const ch = String.fromCodePoint(cp);
    if (!/\p{Script=Latin}/u.test(ch) || !/\p{L}/u.test(ch)) continue;
    const accented = /^[A-Za-z]+$/.test(ch.normalize('NFD').replace(/\p{M}/gu, ''));
    if (!accented && !lookalike(ch).suspicious) missed.push(U(ch));
    if (accented && lookalike(ch).suspicious !== (ch.normalize('NFKC') !== ch)) missed.push(`${U(ch)} (accented)`);
  }
  assert.deepEqual(missed, []);
});
