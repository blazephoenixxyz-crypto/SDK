// Text a token contract chose for itself (its name, its symbol) is not ours to trust: it can hide
// characters a reader cannot see, or copy a ticker with letters from another script that look
// the same. visibleText and tokenText are ported from blazephoenix-mcp src/text.ts (main);
// lookalike is new here.
import { UTS39_ASCII } from './confusables.js';

/** What a reader cannot see, removed from any string. "Cannot see" is Unicode properties, not a
 *  list: control characters (Cc), format characters (Cf), every default-ignorable code point and
 *  a lone surrogate. Tags go without a trace, the rest becomes a space. Line feed and tab stay. */
export function visibleText(s: string): string {
  return s
    .replace(/[\u{E0000}-\u{E007F}]/gu, '')
    .replace(/(?![\t\n])[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, ' ')
    .replace(/\p{Cs}/gu, ' ');
}

/** A string a token contract chose: `visibleText`, then whitespace collapsed and length capped;
 *  a cap inside a surrogate pair drops the half. */
export function tokenText(s: unknown, max = 64): string {
  const t = visibleText(String(s ?? ''))
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > max ? `${t.slice(0, max).replace(/\p{Cs}$/u, '')}…` : t;
}

/** Cyrillic, Greek, Armenian and Latin small-capital forms used to copy tickers, written by hand: each maps to the letter
 *  it copies (a Cyrillic I to 'I'), where the Unicode table may give another prototype. These rows win. */
const HAND: Readonly<Record<string, string>> = {
  // Cyrillic
  '\u0430': 'a', '\u0432': 'b', '\u0435': 'e', '\u043A': 'k', '\u043C': 'm', '\u043D': 'h', '\u043E': 'o', '\u0440': 'p', '\u0441': 'c', '\u0442': 't',
  '\u0443': 'y', '\u0445': 'x', '\u0455': 's', '\u0456': 'i', '\u0458': 'j', '\u0501': 'd', '\u051B': 'q', '\u051D': 'w', '\u04BB': 'h', '\u04CF': 'l',
  '\u0410': 'A', '\u0412': 'B', '\u0415': 'E', '\u041A': 'K', '\u041C': 'M', '\u041D': 'H', '\u041E': 'O', '\u0420': 'P', '\u0421': 'C', '\u0422': 'T',
  '\u0423': 'Y', '\u0425': 'X', '\u0405': 'S', '\u0406': 'I', '\u0408': 'J', '\u04AE': 'Y', '\u0500': 'D', '\u051A': 'Q', '\u051C': 'W', '\u04C0': 'I',
  // Greek
  '\u0391': 'A', '\u0392': 'B', '\u0395': 'E', '\u0396': 'Z', '\u0397': 'H', '\u0399': 'I', '\u039A': 'K', '\u039C': 'M', '\u039D': 'N', '\u039F': 'O',
  '\u03A1': 'P', '\u03A4': 'T', '\u03A5': 'Y', '\u03A7': 'X', '\u03BF': 'o', '\u03BD': 'v', '\u03B9': 'i', '\u03BA': 'k', '\u03C1': 'p', '\u03C4': 't',
  '\u03C5': 'u', '\u03C7': 'x', '\u03B1': 'a',
  // Armenian
  '\u0585': 'o', '\u057D': 'u', '\u0581': 'g', '\u0570': 'h', '\u0578': 'n', '\u054F': 'S', '\u0555': 'O',
  // Latin small capitals (Unicode names LATIN LETTER SMALL CAPITAL A..Z; there is no X): each reads as its capital,
  // and the Unicode table has a row for only some of them.
  '\u1D00': 'A', '\u0299': 'B', '\u1D04': 'C', '\u1D05': 'D', '\u1D07': 'E', '\uA730': 'F', '\u0262': 'G', '\u029C': 'H', '\u026A': 'I', '\u1D0A': 'J',
  '\u1D0B': 'K', '\u029F': 'L', '\u1D0D': 'M', '\u0274': 'N', '\u1D0F': 'O', '\u1D18': 'P', '\uA7AF': 'Q', '\u0280': 'R', '\uA731': 'S', '\u1D1B': 'T',
  '\u1D1C': 'U', '\u1D20': 'V', '\u1D21': 'W', '\u028F': 'Y', '\u1D22': 'Z',
};

/** Case pairs drawn as one letter at two sizes: a Cherokee small letter (U+AB70-ABBF, U+13F8-13FD) is its capital
 *  drawn small, and Georgian Mtavruli (U+1C90-1CBF) is Mkhedruli written at one height (The Unicode Standard 16.0,
 *  section 7.7.1). The Unicode table maps some letters of such a pair and not the other: a row for one case is written
 *  for the other, so a ticker and its other-case form keep one skeleton. A row the table has stays. Scripts whose two
 *  cases are drawn differently (Latin, Greek, Cyrillic, Armenian) keep the table's rows as they are. */
const MTAVRULI = /[\u1C90-\u1CBF]/u;
const oneShape = (k: string, p: string) => /\p{Script=Cherokee}/u.test(k) || MTAVRULI.test(k) || MTAVRULI.test(p);
const CASE_ROWS: Readonly<Record<string, string>> = (() => {
  const rows: Record<string, string> = {};
  for (const [k, v] of Object.entries(UTS39_ASCII)) {
    for (const p of [k.toLowerCase(), k.toUpperCase()]) if (p !== k && UTS39_ASCII[p] === undefined && oneShape(k, p)) rows[p] = v;
  }
  return rows;
})();

/** Letters above ASCII that render like ASCII letters or digits: every row of the Unicode confusables table from one
 *  code point to ASCII (a ligature reads as two letters) (src/confusables.ts, generated), the case rows (Cherokee, Georgian), then the hand rows over them. */
export const CONFUSABLE: Readonly<Record<string, string>> = { ...UTS39_ASCII, ...CASE_ROWS, ...HAND };

/** The rules a stored skeleton key was made with: FNV-1a (32 bits, hex) of the CONFUSABLE rows sorted by code point.
 *  A key stamped with another value was made by an older table and is not compared (src/find/onchain/symbols.ts keysOf). */
export const SKELETON_VERSION: string = (() => {
  let h = 0x811c9dc5;
  for (const ch of JSON.stringify(Object.entries(CONFUSABLE).sort(([a], [b]) => a.codePointAt(0)! - b.codePointAt(0)!))) {
    h = Math.imul(h ^ ch.codePointAt(0)!, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
})();

const SCRIPTS = ['Latin', 'Cyrillic', 'Greek', 'Armenian', 'Cherokee', 'Georgian', 'Coptic', 'Arabic', 'Hebrew', 'Han',
  'Hiragana', 'Katakana', 'Hangul', 'Thai', 'Devanagari'] as const;
const SCRIPT_RE = SCRIPTS.map((s) => [s, new RegExp(`\\p{Script=${s}}`, 'u')] as const);

export interface LookalikeReport {
  /** true when any reason below holds. A warning, not a verdict. */
  suspicious: boolean;
  /** Fixed sentences: hidden characters, mixed scripts, confusable letters, compatibility forms. */
  reasons: string[];
  /** Scripts the visible letters belong to (Common and Inherited left out). */
  scripts: string[];
  /** The text folded to ASCII where a letter has a known lookalike, NFKC, upper case: two strings
   *  with the same skeleton read the same to a person. */
  skeleton: string;
}

/** The ASCII reading of a string: NFKC (fullwidth and mathematical letters become plain ones),
 *  confusable letters mapped to the ASCII letter they copy, invisible characters dropped, upper case. */
export function skeleton(s: unknown): string {
  const v = tokenText(s, 256).normalize('NFKC');
  let out = '';
  for (const ch of v) out += CONFUSABLE[ch] ?? ch;
  return out.replace(/\s+/g, '').toUpperCase();
}

/** Does this text (a symbol or name a contract chose) look like something it is not? */
export function lookalike(s: unknown): LookalikeReport {
  const raw = String(s ?? '');
  const reasons: string[] = [];
  if (tokenText(raw, raw.length + 1) !== raw.replace(/\s+/g, ' ').trim()) reasons.push('hidden characters: invisible or control characters were removed');
  const vis = tokenText(raw, 256);
  const scripts: string[] = [];
  for (const ch of vis) for (const [name, re] of SCRIPT_RE) if (re.test(ch) && !scripts.includes(name)) scripts.push(name);
  if (scripts.length > 1) reasons.push(`mixed scripts: ${scripts.join(' + ')}`);
  const conf = [...vis].filter((ch) => CONFUSABLE[ch] !== undefined);
  if (conf.length > 0) reasons.push(`confusable letters: ${conf.map((c) => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`).join(' ')} look like ASCII ${conf.map((c) => CONFUSABLE[c]).join('')}`);
  if (vis.normalize('NFKC') !== vis) reasons.push('compatibility forms: fullwidth, mathematical or other letters that fold to plain ones');
  // skeleton's upper case reads some letters as ASCII that no row above names (U+0131 as I, U+00DF as SS).
  const fold = [...vis].filter((ch) => ch.codePointAt(0)! > 0x7f && CONFUSABLE[ch] === undefined && ch.normalize('NFKC') === ch
    && /^[A-Z0-9]+$/.test(ch.toUpperCase()));
  if (fold.length > 0) reasons.push(`case folding: ${fold.map((c) => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`).join(' ')} reads as ASCII ${fold.map((c) => c.toUpperCase()).join('')}`);
  // Any other Latin letter above ASCII that is not an ASCII letter with accents (IPA letters, letters with a stroke or a
  // hook, turned letters): no table lists every one a reader takes for an ASCII letter, so each is named. Common in
  // some languages' names (U+00F8, U+0142): a warning, not a verdict.
  const other = [...vis].filter((ch) => ch.codePointAt(0)! > 0x7f && /\p{Script=Latin}/u.test(ch) && /\p{L}/u.test(ch) && CONFUSABLE[ch] === undefined
    && ch.normalize('NFKC') === ch && !/^[A-Z0-9]+$/.test(ch.toUpperCase()) && !/^[A-Za-z]+$/.test(ch.normalize('NFD').replace(/\p{M}/gu, '')));
  if (other.length > 0) reasons.push(`Latin letters outside ASCII: ${other.map((c) => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`).join(' ')} are not an ASCII letter with accents`);
  return { suspicious: reasons.length > 0, reasons, scripts, skeleton: skeleton(raw) };
}
