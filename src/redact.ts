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

type Span = [number, number];
/** A text being cut: text[k] stands for source.slice(lo[k], hi[k]) (null: the source itself). */
type Cutting = { text: string; lo: number[] | null; hi: number[] | null };

/** st with every hit [a, b) replaced by MARK; the source span of each hit goes to spans. */
function put(st: Cutting, hits: Span[], spans: Span[]): void {
  const { text } = st;
  const lo = st.lo ?? Array.from({ length: text.length }, (_, k) => k);
  const hi = st.hi ?? Array.from({ length: text.length }, (_, k) => k + 1);
  let out = '';
  const nlo: number[] = [];
  const nhi: number[] = [];
  let last = 0;
  for (const [a, b] of hits) {
    const src: Span = [lo[a]!, hi[b - 1]!];
    spans.push(src);
    out += text.slice(last, a) + MARK;
    for (let k = last; k < a; k++) { nlo.push(lo[k]!); nhi.push(hi[k]!); }
    for (let k = 0; k < MARK.length; k++) { nlo.push(src[0]); nhi.push(src[1]); }
    last = b;
  }
  for (let k = last; k < text.length; k++) { nlo.push(lo[k]!); nhi.push(hi[k]!); }
  st.text = out + text.slice(last);
  st.lo = nlo;
  st.hi = nhi;
}

/** Every match of a skeleton in longs replaced in st (put), from its first to its last character. */
function cut(st: Cutting, longs: readonly string[], spans: Span[]): void {
  let s = skel(st.text);
  for (const f of longs) {
    const hits: Span[] = [];
    let i = s.sk.indexOf(f);
    while (i >= 0) {
      hits.push([s.from[i]!, s.to[i + f.length - 1]!]);
      i = s.sk.indexOf(f, i + f.length);
    }
    if (hits.length) {
      put(st, hits, spans);
      s = skel(st.text);
    }
  }
}

const alnum = (c: string | undefined) => c !== undefined && /^[A-Za-z0-9]$/.test(c);

/** Every match of the skeleton k replaced in st (put) where it stands alone: no [A-Za-z0-9] just before
 *  its first or just after its last character. */
function alone(st: Cutting, k: string, spans: Span[]): void {
  const { text } = st;
  const s = skel(text);
  const hits: Span[] = [];
  let i = s.sk.indexOf(k);
  while (i >= 0) {
    const a = s.from[i]!;
    const b = s.to[i + k.length - 1]!;
    if (!alnum(a > 0 ? text[a - 1] : undefined) && !alnum(text[b])) {
      hits.push([a, b]);
      i = s.sk.indexOf(k, i + k.length);
    } else {
      i = s.sk.indexOf(k, i + 1);
    }
  }
  if (hits.length) put(st, hits, spans);
}

/** text with every span replaced by MARK; spans that overlap are joined (one MARK), spans that only touch
 *  are not. */
function join(text: string, spans: Span[]): string {
  spans.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
  let out = '';
  let last = 0;
  let a = 0;
  let b = -1;
  for (const [x, y] of spans) {
    if (x < b) {
      b = Math.max(b, y);
      continue;
    }
    if (b >= 0) {
      out += text.slice(last, a) + MARK;
      last = b;
    }
    [a, b] = [x, y];
  }
  if (b >= 0) {
    out += text.slice(last, a) + MARK;
    last = b;
  }
  return out + text.slice(last);
}

// ---- Basic credentials: every byte sequence a client may encode, and the header whatever it holds ----
// A byte string holds one byte per character (0-255), as btoa and atob read and write it.

/** The UTF-8 bytes of s, one character at a time: a spread of every byte would throw RangeError on a
 *  long credential. */
const utf8 = (s: string): string => {
  let out = '';
  for (const b of new TextEncoder().encode(s)) out += String.fromCharCode(b);
  return out;
};
/** The bytes of s written one per character (latin-1, what btoa and HTTP clients send), or null when a
 *  character is above U+00FF and has no such form. */
const latin1 = (s: string): string | null => (/^[\x00-\xff]*$/.test(s) ? s : null);

/** Every byte sequence a client may send for the parts joined by ':': percent-decoded, as written and
 *  percent-encoded, each in UTF-8 and in latin-1. */
function credBytes(parts: readonly string[]): string[] {
  const out = new Set<string>();
  const enc = parts.map((p) => quote(unquote(p)));
  const forms = [parts.map(unquote), parts, ...(enc.every((q) => q.length === 1) ? [enc.map((q) => q[0]!)] : [])];
  for (const f of forms) {
    const s = f.join(':');
    out.add(utf8(s));
    const l = latin1(s);
    if (l !== null) out.add(l);
  }
  return [...out];
}

/** The bytes of a base64 or base64url token (padded or not), or null when it has no such reading. */
function unbase64(t: string): string | null {
  const s = t.replace(/=+$/, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]+$/.test(s) || s.length % 4 === 1) return null;
  return atob(s + '='.repeat((4 - (s.length % 4)) % 4));
}

/** The value of an Authorization header (any header name ending in it): a list of one or more auth-params
 *  (Digest and the like) and what follows it up to the next gap, or one token. An auth-param: a name, '='
 *  (spaces before it, or after it when a quote follows: a padded base64 token then a word is no
 *  parameter), then a quoted value (quoted pairs read), the same quoted value as JSON
 *  writes it (\"...\"), or a token. Explicit ASCII classes only, so the plugin's regex is this one;
 *  no two ways to match the same text, so no backtracking blow-up. */
const C = String.raw`(?:[^ \t\r\n"'<>\\]|\\[^ \t\r\n"'<>\\])+`;
const P = String.raw`[A-Za-z0-9!#$%&*+.^_\x60|~-]+(?:[ \t]+=[ \t]*|=(?:[ \t]+(?=\\?"))?)(?:"(?:[^"\\\r\n]|\\[^\r\n])*"|\\"(?:[^"\\\r\n]|\\[^"\r\n])*\\"|[^ \t\r\n",]*)`;
const AUTH = new RegExp(String.raw`(^|[^A-Za-z0-9_-])([A-Za-z0-9_-]*authorization\\?["']?[ \t]*[:=][ \t]*\\?["']?)([A-Za-z][A-Za-z0-9!#$%&*+.^_\x60|~-]*[ \t]+(?=[^ \t\r\n=]))?(${P}(?:[ \t]*,[ \t]*${P})*(?:${C})?|${C})`, 'gi');
/** A Basic token anywhere: the word basic, then a base64 or base64url token (punctuation after it is not
 *  part of it) that reads as bytes holding ':'. */
const BASIC = /(^|[^A-Za-z0-9_-])(basic[ \t]+)([A-Za-z0-9+/_-]+=*)/gi;
/** A run that may be base64 or base64url. */
const RUN = /[A-Za-z0-9+/_-]+={0,2}/g;

/** text with every Authorization value, every Basic token and every base64 run that reads as a known
 *  credential (or as a known user, ':' and anything) replaced by MARK; scheme and header name are kept. */
function basic(text: string, keys: Keys): string {
  return join(text, basicSpans(text, keys));
}

/** The spans basic replaces: the value of every Authorization match, every Basic token, every run. */
function basicSpans(text: string, keys: Keys): Span[] {
  const spans: Span[] = [];
  const end = (m: RegExpMatchArray): Span => [m.index! + m[0].length - m.at(-1)!.length, m.index! + m[0].length];
  for (const m of text.matchAll(AUTH)) spans.push(end(m));
  for (const m of text.matchAll(BASIC)) if (unbase64(m[3]!)?.includes(':')) spans.push(end(m));
  for (const m of text.matchAll(RUN)) {
    const b = unbase64(m[0]);
    if (b !== null && (keys.creds.has(b) || keys.users.some((u) => b.startsWith(`${u}:`)))) spans.push(end(m));
  }
  return spans;
}

/** The skeletons to take out, and what a Basic credential of the URLs is: the bytes of user:password
 *  and of each user. */
type Keys = { longs: string[]; shorts: string[]; creds: Set<string>; users: string[] };
const NONE: Keys = { longs: [], shorts: [], creds: new Set(), users: [] };

/** The skeletons to take out for secrets. A piece under min (skeleton length) is not searched. At
 *  min = SHORT (the shared rule): null when a query value, user, password or fragment is under SHORT,
 *  as it cannot be removed safely and the text is withheld; a shorter path segment is removed where it
 *  stands alone. Above SHORT (the remembered URLs) a shorter piece is only left out, never null. */
function keysOf(secrets: Iterable<string>, min = SHORT): Keys | null {
  const longs = new Set<string>();
  const shorts = new Set<string>();
  const basicCreds = new Set<string>();
  const users: string[] = [];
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
    // F5: an Authorization: Basic header the node may print back, in every byte sequence a client sends;
    // base64 or base64url, padded or not, each in every FORMS spelling (%-encoded, JSON, HTML)
    const bytes = p.at ? credBytes([p.user, p.pw]) : [];
    for (const b of bytes) basicCreds.add(b);
    if (p.at && p.user) users.push(...credBytes([p.user]));
    const b64s = bytes.map(btoa);
    const basics = [...b64s, ...b64s.map((b) => b.replace(/\+/g, '-').replace(/\//g, '_'))];
    for (const k of longsOf([...basics, ...basics.map((b) => b.replace(/=+$/, ''))], min)) longs.add(k);
    if (min === SHORT) for (const s of segs) if (cps(sk(s)) > 0 && cps(sk(s)) < SHORT) shorts.add(s);
  }
  const byKey = [...shorts].sort((a, b) => cps(sk(b)) - cps(sk(a)) || cmp(sk(a), sk(b)) || cmp(a, b));
  return { longs: order(longs), shorts: byKey.map(sk), creds: basicCreds, users };
}

/** The pieces cut and the Authorization values, Basic tokens and base64 of a known credential (basic),
 *  both found in the text as given: a cut piece can neither take a header name away nor split a token.
 *  Then basic once more on the result. No Buffer: the SDK also runs in browsers. */
function apply(text: string, keys: Keys): string {
  const spans = basicSpans(text, keys);
  const st: Cutting = { text, lo: null, hi: null };
  cut(st, keys.longs, spans);
  for (const k of keys.shorts) alone(st, k, spans);
  return basic(join(text, spans), keys);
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
let knownKeys: Keys = NONE;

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
  knownKeys = NONE;
}

/** text with every remembered piece of every remembered RPC URL taken out (rememberSecret), and every
 *  Authorization value and Basic token whatever URL it came from. */
export function redactKnown(text: string): string {
  return apply(text, known.size === 0 ? NONE : knownKeys);
}
