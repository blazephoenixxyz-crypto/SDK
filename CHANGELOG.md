# Changelog

## Unreleased — X-Ray: the probe's free choices, fractions and balances are no longer a way out

### xray: a token can no longer tell the probe from a user by what the probe chose

- Actors: when `X`/`Y` are not given they come from a 32-byte `salt` that `xrayStart` draws once
  and records in the state input, so they cannot be precomputed from the public input. `N`, `X`,
  `Y` and `salt` are validated (`bad_input`).
- Confirmation round (tier A): the same amounts are simulated again with the approval unlimited and
  one block before each sale, and each call at the gas it was measured to use plus wallet headroom
  (3/2 + 50,000). A step that answers differently makes the run `NOT_MEASURED`.
- Legacy price (tiers B, C): base fee + tip, not twice the base fee.
- Fractions: the sale fraction (20-80 %) and the two transfer fractions (5-20 %) are drawn per run
  from the salt, in whole percents. Every amount the probe chooses is floored to `GRID` (10,000
  base units), where a whole-bps tax reads back exactly, rounded down or up. The later sale still
  sells the whole remainder.
- Continuity (tiers A, C): `totalSupply()` is read around every move next to the actor's balance.
  Between moves neither may change: a fall of the actor's balance (a fee on approval) is a tax floor
  and condemns at `maxTaxBps`; a rise, a supply change, or a value not read is `NOT_MEASURED`.
  Supply minted inside a move (a fee hidden by a mint to the pair) makes that move's reading not
  identifiable. The supply reads add up to 8 reads at tier C (10 at tier A): the tier C `eth_call` asks
  for up to 2,400,000 more gas.
- Reads (tier A): every balance and `totalSupply()` read goes through a forwarder that
  `STATICCALL`s the token, injected by a code override at an address drawn from the salt (its code
  hash changes per run), never as a transaction of the actor, so a token cannot mark an account that
  reads its balance by transaction. Tier B's injected probe already read by `STATICCALL`; tier C reads
  by `CALL` from Multicall3, stated in `TIER_LIMITS.C`. A node that refuses a code override in
  `eth_simulateV1` now steps down the ladder.
- `TIER_LIMITS` A, B and C state the actor-history, amounts and continuity and read limits.

### text: lookalike tickers in other Latin letters

- `skeleton` reads Latin small capitals as their capital and ligatures as their letters (the
  Unicode confusables rows with a sequence target, now generated: 664 rows from 594).
- `lookalike` names any other Latin letter above ASCII that is not an ASCII letter with accents
  (IPA letters, letters with a stroke or a hook): "Latin letters outside ASCII". It is a warning, not
  a verdict, and also names such letters in ordinary names (U+00F8, U+0142).
- `redactSecrets`, and every `BlazeError` message through the remembered RPC URLs: a Basic credential of a configured RPC URL is taken out in every byte sequence a client may send for `user:password`: percent-decoded, as written and percent-encoded, each in UTF-8 and in latin-1 (one byte per character, as `btoa` and HTTP clients encode it), in base64 and base64url, padded or not, in every spelling the other pieces are taken out in. A base64 run that reads as a configured user followed by `:` is taken out whatever the password. The value of any header whose name ends in `authorization`, in any letter case (`Proxy-Authorization` included; one token or an auth-param list such as Digest), becomes `[redacted]` with the header name and scheme kept, whatever URL it came from; so does a token after the word `basic` that reads as base64 of bytes holding `:`. A `Basic realm=` challenge and the words `basic auth` are kept. An Authorization value and a Basic token are taken out even when no RPC URL is remembered. Pinned by 17 new vectors shared with the MCP server and the Hermes plugin (66 cases, 54 redact and 12 seal) and by checks on the `BlazeError` path.

## 1.10.0 — lookalike confusables table; simulate reads the allowance; usdValue price impact

### simulate reads the allowance; the 0.1% floor names what it leaves out

- `simulate(plan, from)` reads the allowance of `from` for the Router when it runs, for any plan
  with an approval step. Before, it took `plan.approval.current` from when the plan was built: a
  plan built before the approval kept answering `allowance`, and a plan built without `from` was
  not checked for the account asked.
- `execute` names the approval hash when a read in `simulate` fails after the approval was sent:
  the `rpc_error` carries `details.approvalHash` and the hash in its message. Before, that allowance
  read failed without the hash of the transaction already sent.
- `findToken` returns `belowFloorAddresses`: the proposed addresses under 0.1% of the deepest
  pre-filter measure, deepest first, one per `discovery.belowFloor`. Before, they were only counted.

### declared X-Ray limits; find labels in llms.txt; the bot example

- `TIER_LIMITS.A` names the fixed gas of each simulated call (a Router sale 3,000,000; after an
  intrinsic-gas retry, a share of the block gas limit): a sale that needs more reads as a failed
  sale and is CONDEMN at tier A. A test pins the number to `stepGas`.
- `TIER_LIMITS.A` and `.C` name that no direct sale to the pair is run: a Router sale that fails
  there is CONDEMN with the direct sale not measured.
- `llms.txt`: the "most liquid" label is given only when the first candidate's depth was measured,
  and no sale is simulated unless `xray` is passed; the X-Ray's default X and Y are derived from the
  input; passing your own removes only that input-derived targeting: a token can still single out an
  address it already knows, and at tier B it can recognize the probe by the runtime placed at X
  whatever X is (at tier C the buyer and seller are Multicall3). The finder's X-Ray is not run when `decimals()` or every depth
  size went unread: `xray` is absent when `decimals()` was not read and is `{ error }` when no size
  was measured.
- `examples/phoenix-bot.ts` no longer calls `blazephoenix.xyz/api/xray`, a route the site does not
  serve: `/scan` opens the site's X-Ray tab (a web app button in a private chat, a URL button in a
  group), and a failed reply stays in the handler. Tests keep that route out of the examples and run
  the `/scan` handler on stubs.

### lookalike: letters that upper case reads as ASCII

- `lookalike` gives the reason `case folding: U+0131 reads as ASCII I` for a letter outside ASCII that
  `skeleton`'s upper case turns into ASCII letters (U+0131 as `I`, U+00DF as `SS`). Before, such a
  symbol had an ASCII skeleton and `suspicious: false`. A test sweeps every code point: one whose
  skeleton is ASCII letters or digits always has a reason.

### BZPX token not pinned until launch

- No chain pins a BZPX token address: `CHAINS[n].bzpx` is `undefined` everywhere, and the `BZPX`
  symbol is refused with `bad_request` until the launch address is pinned. Pass the token address.

### lookalike: Georgian Mtavruli and Mkhedruli share their rows

- A Unicode confusables row for a Georgian Mkhedruli letter now holds for its Mtavruli capital, and the
  other way round (3 rows added: U+1CA7 reads `y`, U+10D5 reads `3`, U+10F7 reads `2`), as the Cherokee
  rows already did: Mtavruli is Mkhedruli written at one height, so a Georgian ticker and its other-case
  form have one skeleton and each finds the other. Latin, Greek, Cyrillic and Armenian draw their two
  cases differently and keep the table's rows as they are. `SKELETON_VERSION` changes with the table, so
  an index reading stored before this release is keyed again from its stored symbol and name.

### lookalike: the Unicode confusables table

- `lookalike` and `skeleton` read every one-to-one row of Unicode `confusables.txt` 18.0.0 in which
  one code point above ASCII reads as one ASCII letter or digit (594 rows, `src/confusables.ts`,
  generated by `scripts/gen-confusables.mjs` from the file pinned by its SHA-256). A ticker copied in
  one script outside Cyrillic, Greek and Armenian (Cherokee, Coptic and others) is now `suspicious`,
  and its skeleton is the ticker it copies, so `findToken` lists it next to the real one. The
  hand-written Cyrillic, Greek and Armenian rows are unchanged and take precedence. A Cherokee row
  holds for both cases of the letter (22 rows added), so a Cherokee ticker and its lower-case form
  have one skeleton and each finds the other.
- A token reading in the on-chain index now carries `kv`, the hash of the table its skeleton keys were made with
  (`SKELETON_VERSION`). A reading stored without it, or with another one, is keyed again from its stored symbol and
  name; one whose text was cut at 64 characters is read again by the first `updateIndex` that completes its
  symbol-reading step, and until then is not found by its text. An update that returns before that step (for
  example, Multicall3 has no code at its target block) or stops inside it says why in `run.errors` or
  `run.stopped`: check them after each update. A `FileStore` written before
  this release finds the Cherokee ticker by both its own text and `PEPE` without being rebuilt.

### usdValue: marginal price and price impact

- `usdValue` adds `marginalUnitPrice`, `marginalUsdValue`, `marginalUsd`, `impactBps` and `reference`
  (the reference ladder). `usdValue` / `usd` keep their meaning: the exit value of the amount.
- `unitPrice` is now the marginal price (USD per whole token at the reference size), no longer
  `usdValue / amountIn`, which is the average price of the amount's own quote and fell with size
  (1M WETH on Base read 8.30 USD per WETH against about 1,644 at the margin).
- A token other than the dollar token now takes two eth_calls whenever its `decimals()` reads (the
  ladder needs it from the first); one when `decimals()` fails and the direct route touches no other
  token. The bound stays at most 4.

#### quote: every call returns its own copy

- `quote` returned the cached `Quote` object itself, on a cache hit and to every caller sharing
  one in-flight read: a caller that wrote into it (a hop, `amountOut`) changed the next quote of
  another caller for up to `cacheTtlMs`. Every call now returns its own copy (`structuredClone`),
  as it did before the copy was dropped in an unrelated change.
#### usdValue: a leg the Router would not execute, or off its tokens, is not measured

- A via leg whose `previewPlan` answers `canExecute: false`, or whose route does not run from the
  leg's `tokenIn` to its `tokenOut` through chained hops, is now `'not measured'` with its reason;
  before, its `netOut` was measured and could set `usdValue` (the minimum over the vias).
- `UsdLegReading.canExecute` (new, optional): `usdFromVias` refuses a leg with `canExecute: false`;
  readings without the field are measured as before.
#### verifySwapExactIn and phoenixCheck fail closed on malformed input

- `verifySwapExactIn` refuses (`calldata_mismatch`) when `minOutAtLeast` is missing or not a bigint.
  `bigint < undefined` is false, so bytes with a 1 wei minimum verified when the floor was absent.
- `phoenixCheck` blocks unless `canExecute === true` (verdict and `priceImpact.verdict`): a caller-built
  Preview with `canExecute: 'false'` or `1` was truthy and came back `ok`. The execution check's
  reverted-dry-run branch reads it the same way (`blocked`, not `danger`).
#### Third-party signals: provider text is sanitized and capped

- `stockGuardNav` and `proofOfStockIssuer` pass every provider string through `tokenText`: invisible
  and control characters (bidi overrides included) become a space, line breaks and runs of spaces
  collapse to one, and the text is capped with a trailing `…`. `symbol`, `issuer`, `checkedAt` and
  `imitatesSymbol` (also in the impostor `headline`) at 64 chars, `providerDisclaimer` at 200.
#### buildSwap: zero recipient and absolute deadline window

- `buildSwap` refuses `recipient` 0x0000000000000000000000000000000000000000 (`bad_request`): it passes
  the address pattern, and a swap to it burns the output. The API already refuses it.
- An absolute `deadline` must be a bigint with now < deadline <= now + 3600 s (the 3600 s ceiling of
  `deadlineSec`); otherwise `bad_request`. A past or zero deadline only reverts on-chain, and a far one kept
  a signed swap executable for as long.
#### Exported helpers refuse input outside their type

- `wholeToBase` refuses a string that is not a decimal (`'1.5.2'`, `''`, `'-1'`) with `bad_request`;
  `fromBaseUnits` refuses a string that is not an integer (`''`, `'0x10'`) with `invalid base units`.
- `reach` refuses a threshold that is not a finite number (`bad_request`): NaN took every rung.
- `buildIndex` / `updateIndex` refuse a `chainId` that is not a positive integer, before any lock or store read.
- `usdFromVias` refuses `tokenDecimals` that is not an integer 0..255 or null (`bad_request`).
#### Error texts: configured RPC keys taken out by value

- Every RPC URL the SDK is configured with is now taken out of every error text (`BlazeError.message`,
  its `cause` chain and every text `scrubUrls` cleans) by value, in any shape a node prints it: without
  the scheme, the host alone, a path segment, a query value, user or password, the key alone, upper
  case, slash-escaped, split by an invisible character. Before, only text shaped like a URL was scrubbed.
- The rule is the one of the Hermes plugin and the MCP server, pinned by the same 37 redact vectors
  (`test/fixtures/scrub-vectors.json`). Only pieces of 8 characters or more are remembered: a shorter
  query value, user, password, fragment or path segment is left to the URL-shaped scrub alone, so a
  short value (`?chain=1`, `/v2/`) never withholds or cuts up normal messages. The last 32 configured
  URLs are remembered, first in first out.
- `scrubUrls` cuts every URL to its host first and takes the remembered values out after. In the
  other order a remembered URL that is a prefix of the quoted one (`https://rpc.example.org` against
  `https://rpc.example.org/v2/KEY`) left `[redacted]/v2/KEY`, which no longer reads as a URL.
- `BlazeError` runs `scrubUrls` on its message (it ran only the remembered values), so a transport error's first line quoted by `rpc_error` (read errors, `simulate`) no longer prints a key under a remembered prefix.
- Untrusted node and token text (`simulate`'s `ok:false` reason, a decoded `Error(string)` reason) now runs `scrubUrls` before it is cleaned and capped, so an RPC URL quoted there no longer prints its key.
- `findToken`: a candidate's read-failure `reason` (node error text, which quotes the RPC URL) now runs `scrubUrls` before it is cleaned and capped, so the key of your RPC URL no longer reaches the answer.
#### Remote JSON bodies are capped

- The deployment registry document and the findToken third-party sources (CoinGecko, Dexscreener)
  now refuse a body past 2,000,000 bytes (`body over 2000000 bytes`), the cap the third-party
  signals already had. A streamed body is cancelled as soon as it passes the cap; before, it was read
  whole until the deadline. A transport with no stream reader is read through `text()`, not `json()`.
- The cap counts bytes as received (UTF-8), the unit of the API and the MCP, for these readers and
  for the third-party signals, which counted UTF-16 chars before: a multibyte body now reaches the
  cap sooner (up to half as many chars).
#### RPC answers are capped at 4,000,000 bytes; viem peer floor raised to 2.37.2

- An answer from an `http(s)` RPC URL is refused past 4,000,000 bytes as received (`rpc_error`,
  `RPC answer over 4000000 bytes`), the cap of the Hermes plugin and of the API on an upstream
  answer. Before, only viem's own default (10,485,760 bytes, from viem 2.54.0) applied, or none. The
  read is cancelled at the cap; a content-length header is not trusted. A batched request is one
  answer, so the cap applies to the whole batch. A `wss://` transport and an EIP-1193 provider are
  not capped.
- The timeout of an `http(s)` RPC call (`timeoutMs`) now covers reading the answer, not only
  receiving its headers: a slow answer under the cap can now end in `rpc_error` by timeout.
- Peer dependency: `viem` `^2.21.0` → `^2.37.2` (and the dev dependency `^2.19.0` → `^2.37.2`). The
  cap is passed to viem's `http` transport as `fetchFn`, which that transport reads only from viem
  2.37.2 (2.36.1 had the option on the RPC client, not on the transport); an older viem would drop
  the cap without an error.

#### CodeRabbit review fixes: findToken (on-chain index, third-party sources) and crossChainAverage

- `Discovery.target.confirmationsKnown` (new, optional): `indexStatus` now reports the confirmation
  count the stored run was configured with, as that run reported it, instead of 0. A snapshot
  stored by an earlier version has no count: `confirmationsKnown` is `false` and `confirmations`
  reads 0, meaning unknown. The type of `confirmations` is unchanged. Until a new run record
  commits, the whole stored target (block, hash, confirmations) is the one reported.
- On-chain index: `symbol()` and `name()` are read at the target block's hash (EIP-1898,
  `requireCanonical`), not its number, so a reorg after the target's hash check cannot store another
  branch's text under the snapshot. The node must accept a block hash in `eth_call`. When it does
  not serve the hash (a reorg, or no EIP-1898 support), the text step stops: the lot it stops in
  stores nothing and its tokens and those of later lots stay unread, the lots stored before it stay,
  and the reason is in `run.errors`. The Hub and counter reads stay by number.
  A budget stop inside a text lot keeps the tokens read before it.
- On-chain index: every log range a walk stores carries an anchor (`CursorOp.anchor`, new, optional:
  the run's target block and hash) until that hash is checked again, after the scan or by the next run.
  A run stopped before its post-scan hash check is no longer reported complete, and neither is
  `indexStatus` after it; a range written by a run stopped before its `RunOp` stands while its anchor's
  block keeps its hash, so capped runs go on from it instead of reading it again. Records written by an
  earlier version have no anchor and follow the earlier rules.
- On-chain index: chunks of any size are appended without spreading them into `push`; a damaged
  stored line that is not the last is refused (a torn tail is cut by the next append); a source
  re-listed under a kind without a creation event drops its old venues; a range whose logs differ
  from the last run's counter is scanned again once, then reported as inconsistent; malformed
  creation logs, log indexes and lot sizes are rejected; a NaN `concurrency` uses the default.
- `findToken`: a sparse `sizes` array is a `bad_request`; the ticker warning counts tickers among the
  candidates inspected and says how many proposed addresses were not inspected; `includeDust` lifts
  the 0.1% floor only (`maxCandidates` still applies).
- Third-party sources: a 429/5xx answer that is retried has its body cancelled (`resilientFetch`, so
  registry reads get it too), as a final non-OK answer and a body past its deadline already were.
- `crossChainAverage`: with `remoteVersions: true`, the second size is measured only on the Quoter
  of the first. `usdValue` and each chain reading now name the `quoter` they used; a registry
  refresh that moves the Quoter under the same version string leaves the depth `not_measured`,
  with the reason, instead of mixing two deployments.

#### X-Ray: tier A declares its later-sell horizon

- `TIER_LIMITS.A` (and so `limits` and `text` of every tier A report) now says that the later sell
  is one point, N blocks on (block B+4+N, N in `conditions.blocksLater`, `XrayInput.N`, default
  100), and that a tax or limit that turns on by block or time after it, or only in between, is not
  measured. The measurement is unchanged; `llms.txt` says the same.
#### findToken: a stopped index run is never complete

- `discovery.complete` is now `false` whenever this run stopped on its budget (`budgetMs` or
  `maxRequests`), as `FindTokenRequest` documents. It came from the stored snapshot alone, so a run
  stopped over an index completed earlier reported `complete: true`, labelled the first candidate
  `most liquid` and left out the coverage warning. `indexStatus` (no run) is unchanged.

#### findToken: "most liquid" only when a depth was measured

- `WARNINGS.mostLiquid` ("the most liquid by measured depth") is now given only when the first
  candidate's depth is `MEASURED`. When no candidate's depth was measured, the new
  `WARNINGS.depthNotMeasured` takes its place (none is labelled, the order says nothing about
  liquidity); with no candidate, neither is given.
- `WARNINGS.coverage(range, ranked?)`: an incomplete index with no depth measured keeps the coverage
  warning without "the first candidate is the most liquid of those found". `ranked` defaults to
  `true`, so `WARNINGS.coverage(range)` is the text it was.

## 1.9.0 — Phoenix Check: execution cross-check; optional third-party signals

- Every quote and swap also reads the Quoter's dry-run of the same request (`previewPlanExact`)
  in the same block, on your RPC. `checks.execution` compares it with the fast preview: no fill
  in the dry-run while the preview executes, or a preview above it by 2000 bps or more, is
  `danger`; a gap beyond your slippage is `caution`; `not established` when it could not be read.
  The worst of this and the impact verdict is `checks.verdict`.
- When the dry-run priced the same pools as the preview, the quote (`amountOut`,
  `amountOutBasis: 'exact'`) and the minimum come from its net output. On `danger`,
  `buildSwap` throws `execution_mismatch` and returns no transaction.
- `executionCheck: false` in the client options turns the extra read off.
- The quote micro-cache and in-flight reads belong to each client: a client never answers with a
  quote another client read on its own node or under other options (`executionCheck`, `slippageBps`).
- `buildSwap` on Base appends the BlazePhoenix Base Builder Code to the swap calldata as an
  ERC-8021 data suffix (`BASE_BUILDER_SUFFIX`), so Base can attribute the volume. The Router's
  ABI decoder ignores trailing calldata: the swap settles identically with or without it
  (eth_call on Base, block 62703300: same amountOut). Approvals and other chains are unchanged.
- `new BlazePhoenix({ attribution: false })` turns it off.

### Optional third-party signals: StockGuard NAV reference and Proof of Stock issuer check

- New opt-in functions `stockGuardNav`, `proofOfStockIssuer`, `thirdPartySignals` and `navGapBps`
  (also `THIRD_PARTY_LABEL`, `THIRD_PARTY_NOTE`). Nothing calls them for you: `quote`, `buildSwap`
  and the Phoenix Check never request them. A test pins it for `quote()` and the Phoenix Check of
  that quote: byte-identical whether the providers answer, fail or hang, and no `fetch` while
  `quote()` runs.
- They never throw: network errors, timeouts (one 4 s deadline for headers and body), HTTP errors
  and unexpected shapes are `status: 'unavailable'`. Redirects are refused, not followed. No
  cache in the SDK (in a browser, the HTTP cache follows each provider's Cache-Control); no wallet, amount, side or RPC URL in the request (in Node one header,
  `User-Agent: BlazePhoenix/1.9.0 (sdk)`; none added in a browser); the providers see the IP
  address the request comes from, as with any HTTP request. StockGuard gets one fixed URL and the
  row is found by address locally. Fields are copied one by one, so the providers' grades and
  recommended actions never pass through.
- `navGapBps` is `(price - nav) * 10000 / nav`, rounded half away from zero (an exact half such as
  19999 over 20000 stays exact). It is `null` unless both numbers are finite and positive and the
  gap is finite; given a NAV signal, also `null` unless its status is `ok` and its basis is
  verified. Other BlazePhoenix clients compute and round the same way wherever
  `(price - nav) * 10000` is finite (beyond that they return `null`).
- A golden fixture (`test/fixtures/thirdparty-golden.json`, 31 cases) is byte-identical across
  the BlazePhoenix SDK, MCP and Hermes plugin. The "no shipped RPC" test admits the two provider
  hosts in `src/thirdParty.ts` only.
- `CITATION.cff` brought up to date (it still said 1.5.0).

## 1.8.1 — findToken: tokens the pre-filter cannot measure are read

- A token whose venues the pre-filter cannot measure (a Uniswap V4 venue, whose balances sit in
  the shared PoolManager; a pair with no bridge token) was queued after every measured token, so
  `maxCandidates` cheap measured impostors could keep it from being read. The measured tokens and
  those with no or a partial measure now share the slots in two interleaved lanes, the measured
  first; the second lane is ordered by the block of the token's first venue (older first), then
  proposers, then address. A token with such a venue counts as partly measured: its
  `prefilterUsd` is a lower bound and the 0.1% floor does not drop it.
- `FindTokenResult.omittedAddresses` lists the addresses left out by `maxCandidates`, in queue
  order, and `omittedNotMeasured` those of them with no complete pre-filter measure; a warning
  names them whenever `omitted` is above 0.
- The liquidity of a Uniswap V4 venue is still not measured.

## 1.8.0 — findToken (on-chain discovery)

- `findToken({ query, chainId, rpc })` (`@blazephoenix/sdk/find`): candidates for a name or
  ticker, found on chain by default (`sources: "onchain"`): an index of the venues the Hub's
  admitted factories created, built from their creation events on your own RPC and matched
  against the symbols and names read there, so no third party sees the query. Layer 1 covers
  every small source from block 0 and the recent 7-day window of the large ones (more than
  250,000 creation events); `index: "full"` takes them down to block 0. `mode` and `discovery`
  (block, coverage per source against its on-chain counter, `complete`) say what was searched;
  an incomplete index labels the first candidate "most liquid of those found", and not found
  in the covered range is not "does not exist". A failed index is listed in `sources` with its
  error and never falls back to a third party. Found on chain is not endorsed: anyone can
  create a venue.
- The centralized search (CoinGecko and Dexscreener public search) is opt-in only:
  `sources: "centralized"`, or `"both"` with each candidate's `agreement`. Those indexes then see
  the query and are the trust point; a failed index is listed in `sources` with its error.
- Every candidate is read on your RPC: code, symbol, name, decimals, depth at 1% and 5% impact
  over a ladder of USD sizes (a lower bound), and the balances of the venues on the measured
  route. On-chain matches are first ranked by what their venues hold in the bridge tokens in the
  index's block; those under 0.1% of the deepest are counted and left out (`includeDust: true`
  lists them). Ranked by measured depth; the first is labelled "most liquid", never "official",
  and nothing is selected.
- `updateIndex`, `buildIndex`, `searchIndex`, `indexStatus`, `MemoryStore` and `FileStore` run the
  index on its own; `proposals` is the centralized search alone. A source's `large` flag in
  `discovery.coverage`, and `layer2.pending`, use the `smallMax` the run scanned with, not the
  default; `indexStatus({ smallMax })` takes it too, and without it uses the default (the store
  does not record the run's `smallMax`). A store holds one Hub's index per chain: `updateIndex`
  and `buildIndex` refuse a store that holds another Hub's cursor (they throw; index that Hub in
  another store). A custom `IndexStore` must make each `append` call atomic.
- `discovery.complete` is true only when everything was measured: a token whose `symbol()` and
  `name()` reads failed at the transport counts as `unread` (read again next run), not as failed,
  and a kind-1 factory (Slipstream has a counter, Uniswap V3 none) is complete without a counter
  only where the factory answered that it has none (a revert or no data), never after a failed read.
- `prefilterUsd` is a lower bound of what a token's venues hold in the bridge tokens, not its
  liquidity: venues paired with other tokens, venues whose balances do not sit at their address,
  and unread balances add nothing.
- Liquidity of Uniswap V4 venues, and of venue kinds whose balances do not sit at their address,
  is `NOT_MEASURED` with its reason, never 0. Fixed warnings: "most liquid" is not "official",
  impostors copy tickers, liquidity is not safety.
- Every depth size, and the WETH price that values a WETH-paired venue, is read in the block of
  the price probe (`FindReader.usdValue` takes its `blockHash`); a lost block stops the ladder
  with its reason. A probe that quotes 0 at one whole token is retried at 10^3 to 10^12 whole
  tokens. The ticker count is `NOT_MEASURED` when no symbol was read, never 0. An index that
  stalls its response body fails by name after the same 10 s timeout.
- `lookalike`, `skeleton`, `visibleText`, `tokenText`: Unicode checks for ticker impostors
  (hidden characters, mixed scripts, Cyrillic, Greek and Armenian letters that look like ASCII,
  compatibility forms).
- Optional X-Ray per candidate (`xray: { transport }`), off by default.

## 1.7.0 — quoted USD prices, on one chain and across chains

Some of these functions are already prepared for the V2 DEX and the V4 staking engine;
the live contracts they read today are unchanged.

- `crossChainPrice({ chains, client })`: the quoted price of one token on several chains,
  `usdValue` on each chain's own RPC in parallel, as USD per whole token × 1e18 (`USD_E18`),
  rounded down; with min, max, `spreadBps` and `skewSeconds` (both `null` with fewer than two
  chains). The token on each chain is `ETH`, `WETH`, `USDC`, `USDG` or an address; any other
  symbol throws `bad_request`. A chain that measured nothing is `'not_measured'` with its reason,
  never 0.
- `crossChainAverage({ chains, client, maxSkewSeconds })`: the same, plus `medianPriceUsd` (the
  main value) and `depthWeightedPriceUsd`, weighted by the depth two order sizes quoted in the
  same block measure, `D = (a₂ − a₁) · p₁ · p₂ / ((p₁ − p₂) · 10^decimals)`; `null` with a
  reason when a chain's depth is not measured. `maxSkewSeconds` excludes chains whose block is
  older than the newest measured block by more than that; `included` and `excluded` list them.
- Each entry gives its size as `amountIn` (base units) or `amount` (whole tokens, a decimal
  string such as `'1'` or `'0.5'`), exactly one; `amount` is converted on each chain with the
  `decimals()` read on that chain, checked against the decimals read in the pinned block. Too
  many fraction digits, or a failed `decimals()`, makes that chain `'not_measured'` with its
  reason. `depthAmountIn` / `depthAmount` likewise. A token that does not exist on a chain:
  leave that chain out.
- Per chain, `derivation`, taken from `usdValue` (not recomputed): the via of the minimum as a
  readable path (`'TOKEN → WETH → USDC'`), its legs (`amountIn → netOut`, `impactBps`, hops
  with each venue's address, `kind`, `amountIn`, `out`, and the bridge tokens), `scaledFrom` when
  scaled, and every via tried with its status and reason.
- Per chain, `impactBps`: the Quoter's `Route.expectedImpactBps` for the first leg of that via,
  from the same `previewPlan` answer (no extra RPC). The Solver computes it as the mean of its
  legs' impacts weighted by amount, not compounded. `impactSource: 'quoter'`; `impactBasis`
  `'measured'` when every venue of the route has a kind the Quoter reads reserves or concentrated
  liquidity for, `'modeled'` (number kept, venues named in `impactNote`) when any venue uses the
  Quoter's constant default impact (V4, V4-native, external wrapper). Not measured, or the dollar
  token itself: `null`, with `impactNote`, never 0.
- `aggregateQuotedPrices` (the aggregation without RPC), `quotedUnitPriceUsd`,
  `formatQuotedUsd`, `wholeToBase` and `impactKindMeasured`.
- `usdValue` returns `blockTimestamp`, read from the header whose hash pins the reads (`null`
  when not measured or absent), and `blockHash`, the hash that pinned them (`null` when not
  measured); `usdFromVias` takes both as optional readings. Each `UsdLeg` carries the Quoter's
  `impactBps` and `route` (optional, additive).
- `usdValue({ blockHash })` pins every read to the block with that hash: the header is read by
  hash, so a block a reorg replaced throws `rpc_error` instead of reading the new block at the
  same height; a malformed hash throws `bad_request`. `crossChainAverage` quotes the second size
  under the first quote's block hash and returns each chain's `blockHash`; a second size from
  another block, or the same height under another hash, is not measured.

- `usdValue({ chain, token, amountIn })`: the USD value of an amount, read on the Quoter only
  (no oracle, no price API) in one `Multicall3.aggregate3` eth_call, two when the direct route
  touches more tokens, both pinned to one block by its hash (EIP-1898, `requireCanonical`), never
  by number, so a reorg between the two calls cannot mix two blocks. The value is the minimum over
  the direct quote to the dollar token, the quote via WETH and via each token on the direct route
  (up to 8 vias); a via that measured nothing is `'not measured'`, never 0. A reorg that drops the
  block restarts discovery on a new one, at most `USD_SNAPSHOT_TRIES` (2) snapshots; a block lost
  every time, or a node without `blockHash` support, returns `'not measured'` (a result, not a
  throw; built by `usdNotMeasured`). `rpc.requests` is 1 to 4. `usdFromVias` is the pure form.
- `decodeRouterControlLog` reads the Router's rescue and renunciation logs in every
  version's form: `RescueCancelled(token, to)` and `ControlRenounced()` (2.x), and the
  legacy `RescueQueued(token, to, 0)` and `Cfg(0, address(0))`. The live 1.0.0 Routers
  have no rescue door and renounce with `Cfg(0, address(0))`. Exported with
  `ROUTER_CONTROL_EVENTS_ABI` and the topic0 constants `RESCUE_QUEUED_TOPIC0`,
  `RESCUE_CANCELLED_TOPIC0`, `CFG_TOPIC0` and `CONTROL_RENOUNCED_TOPIC0`. The Hub and the
  Gate emit the same `ControlRenounced()` topic, so filter logs by Router address.
- ABIs regenerated from BlazePhoenix-Dex `c5ca6c9`: `ROUTER_ABI` gains `RescueCancelled` and
  `ControlRenounced`. `previewAndEncode` and `previewAndEncodeWithMinOut` stay `view` in the
  ABI (eth_call only), like `previewPlanExact`.
- A token's `decimals()` is read on your node for every human `amount` and every `tokenInfo`
  call, and is no longer remembered for the life of the client. A token whose decimals change
  at the same address (a proxy upgrade, or a redeploy) is now sized in its current units.
- Error contract: these failures are now a `BlazeError` too. An unsupported chain is the
  new code `bad_chain` (it was a plain `Error`). A failed node read in `execute` (allowance,
  approval receipt, swap receipt), in `getFills` (head block) and in `tokenInfo` (`decimals()`)
  is `rpc_error`, and `watchFills` passes a `BlazeError` to `onError`. When waiting for the
  receipt of a transaction `execute` already sent fails, `details.hash` / `details.approvalHash` name it.
- Revert decoding: `GateE` and `AdapterE` are decoded with the reason from the Dex source
  (`DecodedError.contract` gains `'Gate'` and `'Adapter'`). `BLAZE_ERRORS_ABI` holds every
  custom error the Dex sources declare, adapters included, one entry per signature. Only the
  enumerated protocol errors and `Panic` carry a numeric `code`; any other custom error decodes
  by name without one, since its first argument is data. `Error(string)` keeps its text,
  reduced to one printable line of at most 120 characters.
- `@blazephoenix/sdk/xray` (1.6.0), the token X-Ray: `runXray(transport, { chainId, token,
  amountIn, maxTaxBps })` buys, sells and transfers the token in a simulation on your node at a
  pinned block, and sends nothing. Tier A is one `eth_simulateV1` request and also sells at a
  later block; tiers B and C are `eth_call`. Buy, sell and transfer taxes are in bps, and the sell
  tax is read from the real sale. Anything that could not be read is `NOT_MEASURED`, never 0: a
  token that sells its own balance during your sale, an unread balance, a later sale that did
  not run. The verdict is `CONDEMN`, `WARN` or `MEASURED` against your `maxTaxBps` (an integer
  from 1 to 10000, no default), and the report lists the cases its tier does not cover and its
  limits. The ETH received is reported but not compared with the ETH paid, since it includes
  fees and price impact. `xrayStart` and `xrayStep` run the same program without I/O.

## 1.2.1 — one meaning per field

- `quoteExact`: `exactOut` is net of the protocol fee on every Quoter. A 1.x Quoter returns the
  dry-run total gross of the fee, so the SDK now nets it (28 bps, rounded up); the new
  `quoterOut` keeps the scalar exactly as the Quoter returned it.
- `amount` and `amountIn` in the same request must agree. Values that differ are refused with
  `bad_request` instead of one silently winning.
- `simulate`: a revert text that is not a decoded protocol error is reduced to one printable
  line of at most 120 characters.
- The RPC transport refuses to follow an HTTP redirect, so the https-only rule holds past the
  first request.
- Robinhood Chain block time is 0.104 s (was 2 s), which sets the default `getFills` look-back.

## 1.2.0 — `buildSwap` signs your minimum as given, and can take it from the exact quote

- `buildSwap({ exact: true })` also reads `previewPlanExact` in the same block as the route
  it encodes and sets `minOut` from `exactOut`: a fixed 50 bps safety margin first, then
  `slippageBps` off that, and never below the default minimum. On a concentrated route where
  the Solver's capacity clamp keeps the default quote conservative, this minimum tracks the
  dry-run of every leg. The calldata still executes the default route, and an exact read that
  prices another route is refused (`calldata_mismatch`). `plan.exactOut` reports the figure
  used. The default path is unchanged.
- A `userMinOut` passed to `buildSwap` is the minimum the transaction carries, as given. One
  below the quote net of `slippageBps` (or below the on-chain floor) is refused with the new
  code `min_implausible` instead of being raised silently; raise `slippageBps` when a lower
  minimum is intended. With `exact: true`, one above `exactOut` less the margin is refused
  with `min_above_exact`. These are the same rules the site's `/api/quote/decode` applies.
- Base: `CHAINS[8453].bzpx` pinned the BZPX token address of that release. No staking engine is pinned, so `solvency()`
  answers `not_deployed` until one is.

## 1.1.0 — only pinned addresses are routed to by default

- `registry.remoteVersions` (default `false`): a version that only the fetched registry
  document supplies is listed, but `resolve()`, quotes and `buildSwap` use only Router and
  Quoter addresses pinned in this package. The on-chain check of a remote entry reads the
  entry's own contracts, so it cannot tell a real deployment from a look-alike; a new
  deployment now arrives with an SDK release. Set `remoteVersions: true` to opt in after
  checking the addresses yourself (verification on your RPC still runs).
- `USDG` resolves only on Robinhood Chain and `USDC` only elsewhere. Before, `USDG` on
  Ethereum, Base, Optimism or Arbitrum encoded the chain's USDC, a different token.
- `execute()` checks the plan's age again after the approval confirms. A plan that went
  older than `maxQuoteAgeMs` while waiting is rebuilt from `request`, or the swap is not
  sent (`bad_request`) when there is no `request`.
- Credited to the researchers who reported it through the bug bounty.

## 1.0.1 — an RPC error never carries your key

- An `rpc_error` quotes what your node answered with every URL in it reduced to its
  host (`scrubUrls`, built on `redact`), so a key-in-path endpoint (`…/v2/KEY`) stays out
  of every log, transcript and tool output that prints the error. `quoteBatch` failures
  pass through the same scrub.
- The `cause` chain of every `BlazeError` is a scrubbed copy (name and message, URLs reduced
  to their host), so code that logs `error.cause` cannot print the key either.
- `solvency()` fails with a `BlazeError` (`rpc_error`, scrubbed) instead of the raw viem error.
- A remote-sourced 2.x deployment with a zero Hub or Solver address fails verification
  (`deployment_unverified`) instead of skipping the wiring checks.
- `llms.txt` describes the package for agents ([llmstxt.org](https://llmstxt.org) format).
- Credited to the researchers who reported it through the bug bounty.

## 1.0.0 — 100% your RPC

**Breaking.** The SDK no longer talks to `blazephoenix.xyz/api/quote` and ships no RPC
endpoints. Every read is an `eth_call` from your process to the node you configure —
BlazePhoenix pays for none of your reads, and none of them depends on our servers.

### What changed
- `new BlazePhoenix({ rpc })` — `rpc` is a URL, a list (your fallback order), an EIP-1193
  provider, a viem Transport, or a per-chain map of those; or the `BLAZEPHOENIX_RPC_*`
  environment variables (`rpcFromEnv`). Each node's `eth_chainId` is checked once
  (`rpc_chain_mismatch`), and a chain without a node throws `rpc_required`.
- **Versioned deployments.** `version: 'latest' | '1' | '2' | '2.0.0'` per client or per
  call. 1.0.0 is live; 2.0.0 (the final Core/Hub/Solver/Quoter/Router generation) is
  embedded as pending and reaches you through the site registry the day it is deployed —
  pinned addresses cannot be moved remotely, and every remote-sourced set is verified on
  your RPC before first use. `contracts` overrides always win; `registry: { mode: 'embedded' }`
  turns the fetch off.
- **ABIs generated from the Dex sources** (`scripts/gen-abis.mjs`, solc 0.8.36): full Core,
  Hub, Solver, Quoter and Router ABIs, every custom error decodable.
- `buildSwap` — on 2.x, `Quoter.previewAndEncode` returns the preview AND the Router
  calldata in one call; the SDK decodes and verifies every field (amount, recipient,
  deadline, route, minimum) before returning it (`calldata_mismatch` otherwise). On 1.x the
  same `swapExactIn` call is encoded locally. Default slippage 0.5%, never below the
  on-chain floor. Native ETH input (`swapExactInNative`) and `mode: 'best'`
  (`swapBestExactIn`) on 2.x. Approval step with a live allowance check when `from` is set.
- `simulate(plan, from)` and `execute({ wallet, plan })` — approve → simulate → swap →
  realised `amountOut` from the receipt, signed by YOUR WalletClient.
- `quote` accepts `amount` in human units (decimals read on your node), `quoteExact`,
  `quoteBatch` (on-chain `batchQuote` on 2.x), `getFills`/`watchFills` (+ `ExecutionProof`),
  `tokenInfo`, `solvency`, `deployments`, `verifyDeployment`, `toJSON`.
- Errors: `BlazeError` with stable codes; protocol reverts decoded to the reason in the
  contract's own source (`decodeBlazeError`).

### Migrating from 0.5.x
| 0.5.x | 1.0.0 |
|---|---|
| `new BlazePhoenix()` (our API) | `new BlazePhoenix({ rpc: { base: MY_RPC } })` |
| `q.amountOut` (string) | `q.amountOut` (bigint) — `toJSON(q)` for strings |
| `q.quote.impactBps` / `q.quote.effectiveMinOut` | `q.checks.priceImpact.bps` / `q.preview.effectiveMinOut` |
| `quote({ …, recipient })` + `buildSwapTx(q)` | `buildSwap({ …, recipient })` → `plan.steps` |
| `quoteOnChain` / `watchFills({ rpcUrl })` | `blaze.quote` / `blaze.watchFills` |
| ticker resolution (`in=TOSHI`) | pass the 0x address (the SDK never guesses a token) |
| `PUBLIC_RPCS` fallback | removed — bring your node |
| `BlazeApiError` | `BlazeError` |

## 0.5.3

### `QuoteChecks` is now exported
The Phoenix Check type that ships on every `QuoteResponse.checks` is a public
export, so consumers can type the deterministic verdict directly:

```ts
import type { QuoteChecks } from '@blazephoenix/sdk';
```

### Phoenix Bot — a complete, zero-custody Telegram bot
`examples/phoenix-bot.ts` grew from a demo into a full bot, still holding **no
keys**: all five chains with a tappable `/chain` and `/slippage`, human-readable
amounts (decimals inferred, thousands separators), the **Phoenix Check** verdict
on every quote, `/token` shareable group-call cards, `/hot` (the site Radar's
most-traded tokens with per-token **phantom-liquidity** flags), `/about` + `/ask`
(a curated, no-LLM project Q&A that never guesses), **inline mode** for group
calls, the native command menu, and an owner-gated `/stats` (self-tracked, since
Telegram exposes no usage API). Every trade still executes by deep-link into the
user's own wallet — convenience, never custody.

## 0.5.0

### Robinhood Chain (4663)
The SDK now covers all five deployments. `resolveChain` accepts `robinhood`,
`rh`, `robinhood-chain` or `4663`, and `CHAINS[4663]` carries the verified
Router, Quoter, Hub and Solver plus a keyless public RPC. One thing to note when
you wire it: the chain's dollar asset is **USDG, not USDC** — the `usdc` field
holds the chain's canonical dollar token, and a test now pins that address so it
cannot silently drift.

### Bring your own RPC (optional, everywhere)
`rpc` is accepted per request and as a client-wide default:

```ts
const blaze = new BlazePhoenix({ rpc: process.env.MY_RPC });  // once, for every call
await blaze.quote({ chain: 'base', tokenIn: 'WETH', tokenOut: 'USDC', amountIn: 10n ** 18n });
```

The API reads through your node instead of its shared pool. The service is free
and keyless either way and always has been — this exists so sustained
automation can carry its own read volume, which is what keeps the free path
viable for callers who cannot bring a node. Your node is tried first and the
public pool remains the fallback, so supplying one can only improve reliability.
`meta.rpc` reports `byo` or `shared`. If you run a bot, this is the single most
considerate line you can add.

### Phoenix Bot example — market context, whale alerts, wallet connect
- `/price` now prints the on-chain execution number **and** DexScreener's market
  reading (price, 24h move, liquidity, volume, pool age) side by side, labelled
  so nobody confuses a reproducible number with a third party's reading.
- `/scan` runs the phantom-liquidity X-Ray on any token: advertised depth versus
  the balances the pools actually hold.
- `/watch` prices each fill and marks the big ones 🐋 (`WHALE_MIN_USD`, default
  $10,000). If the market read is unavailable the fill still reports — we do not
  invent a number to make an alert fire.
- `/connect` opens the app as a Telegram Mini App so the user connects **there**,
  with 300+ wallets. The bot holds no keys and cannot move funds, because it
  never touches them.

## 0.4.0 — 2026-07-15

- **RPC is now optional everywhere.** `quoteOnChain` / `watchFills` / `getFills`
  work with ZERO configuration: when `rpcUrl` is omitted the SDK falls back
  across public keyless endpoints (`PUBLIC_RPCS`, exported). Bring your own
  node for production throughput. Still no providers and no keys shipped —
  enforced by tests (keyless + https-only).
- **`client.health()`** — service health + per-chain live flags, backed by the
  new `GET /api/health` (zero upstream cost server-side: poll freely).
- The API is now self-discovering: `GET /api` describes every endpoint, and
  each quote response carries `units` + `links` — a consumer that sees one
  response can bootstrap the whole integration.

## 0.3.0 — 2026-07-15

- **Resilience core, on by default** — every client call now ships the same
  meta-patterns the BlazePhoenix edge runs: identical concurrent calls share
  ONE request (singleflight), preview quotes ride a 1s micro-cache (never
  recipient/exact — the execution red line), transient failures (network,
  429, 502–504) retry with jittered backoff honouring the server's
  `retry-after`. Tune via `retries` / `cacheTtlMs`; `manifest()` caches 1h.
- **`pollQuote(client, req, onQuote, { intervalMs })`** — the heartbeat of a
  price bot in one line; overlap-safe, returns a stop function.
- **`examples/phoenix-bot.ts`** — a full Telegram bot with ZERO custody:
  quotes on-chain truth, streams real fills, and executes via deep links in
  the USER's own wallet. No private keys, ever.
- Exposed `resilientFetch` / `singleflight` for power users.

## 0.2.1 — 2026-07-14

- The single-quote endpoint now accepts **any traded token symbol** (`in=TOSHI`)
  — the API resolves unknown tickers to the deepest-liquidity token on the
  target chain and echoes the resolution back in `QuoteResponse.resolved`.
  No SDK code change needed (strings pass through); types + docs updated:
  `resolved` / `resolvedNote` fields, `TokenRef` semantics. Batch endpoint
  remains addresses/built-in symbols only (by design).

## 0.2.0 — 2026-07-14

- **`buildApproveTx({ token, chain, amount, spender? })`** — ready-to-send
  ERC-20 `approve` calldata (defaults to the chain's Router as spender).
  Completes the loop: quote → approve → `buildSwapTx` → send. Zero-dependency
  encoding, verified byte-for-byte against viem in the test suite.
- **`toBaseUnits('1.5', 18)` / `fromBaseUnits(v, 18)`** — precise string↔bigint
  amount conversion (no floats), so callers never hand-count decimals.
- **`MAX_UINT256`** — explicit opt-in constant for unlimited approvals.
- CI workflow (typecheck + build + tests on every push/PR).

## 0.1.0 — 2026-07-14

- Initial release: `BlazePhoenix` client (`quote`, `quoteBatch`, `manifest`),
  `buildSwapTx`, `deepLink`, on-chain module (`quoteOnChain`, `watchFills`,
  `getFills`) with optional viem peer, canonical v1.0.0 ABIs + event topics,
  dual ESM/CJS build, offline test suite, no bundled RPC providers or keys.
