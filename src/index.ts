// @blazephoenix/sdk 1.x — quote, build, verify and execute BlazePhoenix swaps
// 100% on YOUR RPC. No API in the read path, no key, no endpoints shipped.
// Docs: https://github.com/blazephoenixxyz-crypto/SDK

export {
  BlazePhoenix, deepLink, pollQuote,
  type ClientOptions, type BatchItem, type ExecuteOptions, type ExecuteResult,
  type DeploymentReport, type DeploymentCheck, type DeepLinkOptions, type PollOptions,
} from './client.js';
export {
  RpcRouter, rpcFromEnv, transportFrom, isAllowedRpcUrl, redact,
  type RpcConfig, type RpcSource, type Eip1193Like, type TransportOptions,
} from './rpc.js';
export {
  Registry,
  type RegistryOptions, type ResolvedDeployment, type ContractOverride, type ContractOverrides, type DeploymentSource,
} from './registry.js';
export {
  EMBEDDED_DEPLOYMENTS, CONTRACT_KEYS, featuresOf, isDeployed, compareVersions, matchesSelector, validateRegistry,
  type ContractSet, type ContractKey, type DeploymentRegistry, type DeploymentVersion, type DeploymentStatus,
  type VersionSelector, type VersionFeatures,
} from './deployments.js';
export {
  API_BASE, DEPLOYMENTS_URL, CHAINS, SUPPORTED_CHAIN_IDS, NATIVE_TOKEN, PERMIT2, ZERO_ADDRESS, FEE_BPS,
  SWAP_TOPIC0, SURPLUS_TOPIC0, EXECUTION_PROOF_TOPIC0, FEE_TOPIC0, resolveChain,
  RESCUE_QUEUED_TOPIC0, RESCUE_CANCELLED_TOPIC0, CFG_TOPIC0, CONTROL_RENOUNCED_TOPIC0, BASE_BUILDER_SUFFIX,
  type ChainInfo, type SupportedChainId,
} from './constants.js';
export {
  ROUTER_CONTROL_EVENTS_ABI, decodeRouterControlLog, type RouterControlEvent,
} from './controlEvents.js';
export {
  QUOTER_ABI, ROUTER_ABI, SOLVER_ABI, HUB_ABI, CORE_ABI, BLAZE_ERRORS_ABI, ABI_SOURCE_REVISION,
  ERC20_ABI, WETH_ABI, STAKING_SOLVENCY_ABI,
} from './abis.js';
export {
  encodeSwapExactIn, encodeSwapExactInNative, encodeSwapBestExactIn, decodeSwapExactIn,
  verifySwapExactIn, tightenMinOut, minOutFor, routeFingerprint,
  type DecodedSwapExactIn, type SwapExpectation,
} from './calldata.js';
export { phoenixCheck, routeIsConsistent, HARD_IMPACT_BPS, CAUTION_IMPACT_BPS } from './checks.js';
export {
  BlazeError, decodeBlazeError, decodeRevertData, describeProtocolError,
  type BlazeErrorCode,
} from './errors.js';
export {
  buildApproveTx, buildWrapTx, buildUnwrapTx, permit2TypedData, randomPermit2Nonce, encodeSwapExactInWithPermit2,
  toBaseUnits, fromBaseUnits, MAX_UINT256,
  type ApproveOptions, type Permit2Transfer,
} from './erc20.js';
export {
  usdFromVias, usdNotMeasured, usdReferenceSizes, planUsdReference, MULTICALL3, USD_MAX_VIAS, USD_SNAPSHOT_TRIES,
  USD_PROBE_DIVISOR, USD_LADDER_STEP, USD_LADDER_RUNGS,
  type UsdValue, type UsdReference, type UsdReferenceRung, type UsdRungReading, type UsdValueRequest, type UsdVia, type UsdLeg, type UsdRouteHop, type UsdRouteLeg, type UsdSpread, type UsdReadings, type UsdViaReading, type UsdLegReading,
} from './usd.js';
export {
  crossChainPrice, crossChainAverage, aggregateQuotedPrices, quotedUnitPriceUsd, formatQuotedUsd, wholeToBase, impactKindMeasured, USD_E18,
  type QuotedDerivation, type QuotedDerivationLeg, type QuotedDerivationHop, type QuotedDerivationPool,
  type CrossChainEntry, type CrossChainPriceRequest, type CrossChainPrice, type CrossChainAverageEntry,
  type CrossChainAverageRequest, type CrossChainAverage, type QuotedChainPrice, type QuotedPricePoint,
  type QuotedDepthPoint, type QuotedPriceAggregate, type QuotedPriceAggregateOptions, type QuotedIncludedChain,
  type QuotedExcludedChain,
} from './crossChain.js';
export { toJSON, type Jsonify } from './json.js';
export { resilientFetch, singleflight, type RetryOptions } from './resilience.js';
export {
  stockGuardNav, proofOfStockIssuer, thirdPartySignals, navGapBps,
  THIRD_PARTY_LABEL, THIRD_PARTY_NOTE, THIRD_PARTY_TIMEOUT_MS, STOCKGUARD_BOARD_URL, PROOF_OF_STOCK_VERIFY_URL,
  type ThirdPartyFetch, type ThirdPartyOptions, type NavSignal, type NavStatus, type IssuerSignal, type IssuerStatus,
  type ThirdPartySignals,
} from './thirdParty.js';
export type {
  Address, Hex, ChainRef, TokenRef, Leg, Hop, Route, Preview, Verdict, QuoteChecks,
  QuoteRequest, Quote, ExactQuote, TxRequest, SwapRequest, ApprovalStep, SwapPlan,
  SimulationResult, DecodedError, Fill, TokenInfo, SolvencyReport,
} from './types.js';
