// Redaction by the secret itself. A pattern for URLs (scrubUrls) cannot see a key a node prints
// without its scheme, with its slashes escaped, split by an invisible character, as a host label or
// on its own. What the SDK does know is every RPC URL it was configured with: every piece of those
// is taken out of the text, in every form a node may write it, compared on a skeleton that ignores
// case and invisible characters. The rule of the Hermes plugin (bp.py) and the MCP server, pinned by
// the same vectors: test/fixtures/scrub-vectors.json.

/** A piece shorter than this (skeleton length) is never searched inside other text. */
export const SHORT = 4;
export const MARK = '[redacted]';

// Default-ignorable code points that are neither format (Cf) nor control (Cc) characters.
const IGNORABLE: readonly (readonly [number, number])[] = [
  [0x034f, 0x034f], [0x115f, 0x1160], [0x17b4, 0x17b5], [0x180b, 0x180d], [0x180f, 0x180f],
  [0x3164, 0x3164], [0xfe00, 0xfe0f], [0xffa0, 0xffa0], [0xfff0, 0xfff8], [0xe0000, 0xe0fff],
];

const cps = (s: string) => [...s].length;

/** White space, control, format, surrogate or default-ignorable: skipped when text is compared. */
function gap(c: string): boolean {
  if (/^[\s\p{Cc}\p{Cf}\p{Cs}]$/u.test(c)) return true;
  const n = c.codePointAt(0)!;
  return IGNORABLE.some(([a, b]) => a <= n && n <= b);
}

/** s without gap characters, lower-cased where the lower case is one character; for each code unit
 *  of the skeleton, the index in s where its character starts and the index just after it. */
function skel(s: string): { sk: string; from: number[]; to: number[] } {
  let sk = '';
  const from: number[] = [];
  const to: number[] = [];
  let i = 0;
  for (const c of s) {
    if (!gap(c)) {
      const low = c.toLowerCase();
      const k = cps(low) === 1 ? low : c;
      sk += k;
      for (let u = 0; u < k.length; u++) {
        from.push(i);
        to.push(i + c.length);
      }
    }
    i += c.length;
  }
  return { sk, from, to };
}
const sk = (s: string) => skel(s).sk;

/** urllib.parse.unquote: every run of %XX decoded as UTF-8 (a bad sequence becomes U+FFFD), a stray % kept. */
function unquote(s: string): string {
  if (!s.includes('%')) return s;
  return s.replace(/(?:%[0-9A-Fa-f]{2})+/g, (m) => {
    const bytes = new Uint8Array(m.length / 3);
    for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(m.slice(3 * i + 1, 3 * i + 3), 16);
    return new TextDecoder('utf-8').decode(bytes);
  });
}

/** urllib.parse.quote(s, safe="!'()*~-._"): the same unreserved set as encodeURIComponent. */
function quote(s: string): string[] {
  try {
    return [encodeURIComponent(s)];
  } catch {
    return []; // a lone surrogate has no UTF-8 form
  }
}

/** json.dumps(s)[1:-1], with non-ASCII as written or as lowercase \uXXXX (ensure_ascii). */
function pyJson(s: string, asciiOnly: boolean): string {
  const named: Record<string, string> = { '"': '\\"', '\\': '\\\\', '\n': '\\n', '\r': '\\r', '\t': '\\t', '\b': '\\b', '\f': '\\f' };
  let out = '';
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]!;
    const n = s.charCodeAt(i);
    if (named[ch] !== undefined) out += named[ch];
    else if (n < 0x20 || (asciiOnly && n > 0x7e)) out += `\\u${n.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return out;
}

/** s JSON-escaped without its quotes, non-ASCII as written and as \uXXXX, each with '/' as written and
 *  escaped; and s with only its '/' escaped. */
function jsonForms(s: string): string[] {
  const forms: string[] = [];
  for (const asciiOnly of [false, true]) {
    const j = pyJson(s, asciiOnly);
    forms.push(j, j.replace(/\//g, '\\/'));
  }
  return [...forms, s.replace(/\//g, '\\/')];
}

const html = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

/** Every written form of a piece the node may quote; a new form is a new entry. */
const FORMS: readonly ((a: string) => string[])[] = [
  (a) => [a], //                                                    F0 as configured
  (a) => [unquote(a)], //                                           F1 percent-decoded
  (a) => quote(unquote(a)), //                                      F2 percent-encoded
  (a) => [a, unquote(a)].flatMap(jsonForms), //                     F3 JSON-escaped
  (a) => [a, unquote(a)].map(html), //                              F4 HTML-escaped
];

type Parts = { netloc: string; path: string; query: string; frag: string; user: string; pw: string; at: boolean; host: string; bare: string };

const partition = (s: string, sep: string): [string, string, string] => {
  const i = s.indexOf(sep);
  return i < 0 ? [s, '', ''] : [s.slice(0, i), sep, s.slice(i + sep.length)];
};
const rpartition = (s: string, sep: string): [string, string, string] => {
  const i = s.lastIndexOf(sep);
  return i < 0 ? ['', '', s] : [s.slice(0, i), sep, s.slice(i + sep.length)];
};

/** The parts of a URL as urllib.parse.urlsplit cuts them, without its clean-ups. */
function splitUrl(url: string): Parts {
  let rest = url;
  const i = url.indexOf(':');
  if (i > 0 && /^[A-Za-z][A-Za-z0-9+.-]*$/.test(url.slice(0, i))) rest = url.slice(i + 1);
  let netloc = '';
  if (rest.slice(0, 2) === '//') {
    const ks = ['/', '?', '#'].map((d) => rest.indexOf(d, 2)).filter((k) => k >= 0);
    const j = ks.length ? Math.min(...ks) : rest.length;
    netloc = rest.slice(2, j);
    rest = rest.slice(j);
  }
  const [beforeFrag, , frag] = partition(rest, '#');
  const [path, , query] = partition(beforeFrag, '?');
  const [userinfo, at, hostport] = rpartition(netloc, '@');
  const [user, , pw] = partition(userinfo, ':');
  const host = hostport.startsWith('[') ? partition(hostport.slice(1), ']')[0] : partition(hostport, ':')[0];
  return { netloc, path, query, frag, user, pw, at: at !== '', host: host.toLowerCase(), bare: url.replace(/^[A-Za-z][A-Za-z0-9+.-]*:\/\//, '') };
}

function longsOf(pieces: readonly string[], min = SHORT): Set<string> {
  const out = new Set<string>();
  for (const a of pieces) {
    if (!a) continue;
    for (const form of FORMS) for (const f of form(a)) {
      const k = sk(f);
      if (cps(k) >= min) out.add(k);
    }
  }
  return out;
}

/** Code-point order, as Python compares strings. */
function cmp(a: string, b: string): number {
  const x = [...a];
  const y = [...b];
  for (let i = 0; i < Math.min(x.length, y.length); i++) {
    const d = x[i]!.codePointAt(0)! - y[i]!.codePointAt(0)!;
    if (d !== 0) return d;
  }
  return x.length - y.length;
}
const order = (keys: Iterable<string>) => [...keys].sort((a, b) => cps(b) - cps(a) || cmp(a, b));

/** text with every match of a skeleton in longs replaced, from its first to its last character. */
function cut(text: string, longs: readonly string[]): string {
  let s = skel(text);
  for (const f of longs) {
    const hits: [number, number][] = [];
    let i = s.sk.indexOf(f);
    while (i >= 0) {
      hits.push([s.from[i]!, s.to[i + f.length - 1]!]);
      i = s.sk.indexOf(f, i + f.length);
    }
    if (hits.length) {
      let out = '';
      let last = 0;
      for (const [a, b] of hits) {
        out += text.slice(last, a) + MARK;
        last = b;
      }
      text = out + text.slice(last);
      s = skel(text);
    }
  }
  return text;
}

const alnum = (c: string | undefined) => c !== undefined && /^[A-Za-z0-9]$/.test(c);

/** text with every match of the skeleton k replaced where it stands alone: no [A-Za-z0-9] just
 *  before its first or just after its last character. */
function alone(text: string, k: string): string {
  const s = skel(text);
  let out = '';
  let last = 0;
  let i = s.sk.indexOf(k);
  while (i >= 0) {
    const a = s.from[i]!;
    const b = s.to[i + k.length - 1]!;
    if (!alnum(a > 0 ? text[a - 1] : undefined) && !alnum(text[b])) {
      out += text.slice(last, a) + MARK;
      last = b;
      i = s.sk.indexOf(k, i + k.length);
    } else {
      i = s.sk.indexOf(k, i + 1);
    }
  }
  return out + text.slice(last);
}

type Keys = { longs: string[]; shorts: string[] };

/** The skeletons to take out for secrets. A piece under min (skeleton length) is not searched. At
 *  min = SHORT (the shared rule): null when a query value, user, password or fragment is under SHORT,
 *  as it cannot be removed safely and the text is withheld; a shorter path segment is removed where it
 *  stands alone. Above SHORT (the remembered URLs) a shorter piece is only left out, never null. */
function keysOf(secrets: Iterable<string>, min = SHORT): Keys | null {
  const longs = new Set<string>();
  const shorts = new Set<string>();
  for (const url of secrets) {
    const p = splitUrl(url);
    let creds: string[] = [];
    for (const kv of p.query.split('&')) {
      const e = kv.indexOf('=');
      if (e >= 0) {
        const v = kv.slice(e + 1);
        creds.push(v, unquote(v.replace(/\+/g, ' ')));
      }
    }
    creds.push(p.user, p.pw, p.frag);
    creds = [...creds, ...creds.map(unquote)].filter((c) => c);
    if (min === SHORT && creds.some((c) => cps(sk(c)) < SHORT)) return null;
    let segs = p.path.split('/').filter((s) => s);
    segs = [...segs, ...segs.map(unquote)];
    for (const k of longsOf([url, p.bare, p.netloc, p.host, p.path, p.query, ...creds, ...segs], min)) longs.add(k);
    const basic = sk(base64(`${unquote(p.user)}:${unquote(p.pw)}`)); // F5 Basic
    if (p.at && cps(basic) >= min) longs.add(basic);
    if (min === SHORT) for (const s of segs) if (cps(sk(s)) > 0 && cps(sk(s)) < SHORT) shorts.add(s);
  }
  const byKey = [...shorts].sort((a, b) => cps(sk(b)) - cps(sk(a)) || cmp(sk(a), sk(b)) || cmp(a, b));
  return { longs: order(longs), shorts: byKey.map(sk) };
}

/** Standard base64 of the UTF-8 bytes of s (no Buffer: the SDK also runs in browsers). */
function base64(s: string): string {
  let bin = '';
  for (const b of new TextEncoder().encode(s)) bin += String.fromCharCode(b);
  return btoa(bin);
}

function apply(text: string, keys: Keys): string {
  text = cut(text, keys.longs);
  for (const k of keys.shorts) text = alone(text, k);
  return text;
}

/** Text with every piece of every URL in secrets taken out, in every written form (FORMS, and base64
 *  of the user info), compared on the skeleton. Pieces: the URL, without scheme, netloc, host, path,
 *  query, each query value, user, password, fragment, each path segment. A path segment under SHORT
 *  is removed only where it stands alone. null when the text must be withheld (keysOf). */
export function redactSecrets(text: string, secrets: readonly string[]): string | null {
  const keys = keysOf(secrets);
  return keys === null ? null : apply(text, keys);
}

/** The shortest piece of a remembered URL that is searched for (skeleton length). A shorter query
 *  value, user, path segment... is left to the URL-shaped scrub (scrubUrls): searching every error
 *  text for it would withhold or cut up normal messages ("v2", "chain=1"). */
const KNOWN_MIN = 8;
/** How many configured URLs are remembered, first in first out. */
const KNOWN_MAX = 32;

// The last KNOWN_MAX RPC URLs this process was configured with (rememberSecret), and their keys.
const known = new Set<string>();
let knownKeys: Keys = { longs: [], shorts: [] };

/** Remember an RPC URL the SDK was configured with: from now on no error text carries any of its
 *  pieces of KNOWN_MIN characters or more. */
export function rememberSecret(url: string): void {
  const u = url.trim();
  if (!u || known.has(u)) return;
  known.add(u);
  if (known.size > KNOWN_MAX) known.delete(known.values().next().value as string);
  knownKeys = keysOf(known, KNOWN_MIN)!; // never null above SHORT
}

/** Test hook: forget every remembered URL. */
export function __resetSecrets(): void {
  known.clear();
  knownKeys = { longs: [], shorts: [] };
}

/** text with every remembered piece of every remembered RPC URL taken out (rememberSecret). */
export function redactKnown(text: string): string {
  return known.size === 0 ? text : apply(text, knownKeys);
}
