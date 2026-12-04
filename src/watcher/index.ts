// Off-chain watcher (lane C, M7): Pyth price source with Chainlink fallback, mirror poller, kill-condition trigger engine with automatic exit (PROPOSAL 6.9).
export { startWatcher, loadWatchedTakes, pairsForTake } from "./watcher.js";
export type {
  FireInfo,
  HealthFactorReader,
  WatchedCondition,
  WatchedLeg,
  WatchedTake,
  Watcher,
  WatcherDeps,
} from "./watcher.js";
export {
  DEFAULT_MAX_CONFIDENCE_RATIO,
  MAX_FUTURE_SKEW_SEC,
  checkPrice,
  evaluateKillConditions,
  markToMarket,
  type DrawdownResult,
  type EvaluateOptions,
  type MarkLeg,
  type PriceCheck,
} from "./kill.js";
export { PYTH_FEED_IDS, PAIR_ALIASES, USD_STABLES, feedIdFor, pairsForFeed, usdPairFor } from "./feeds.js";
export {
  NoFeedError,
  NotEntitledError,
  createPythPriceSource,
  hermesAdapter,
  notEntitledFeed,
  pythOptionsFromEnv,
  type HermesLike,
  type ParsedFeed,
  type PythPriceSourceOptions,
} from "./pyth.js";
export {
  CHAINLINK_DERIVED,
  CHAINLINK_FEEDS,
  NoChainlinkFeedError,
  StaleRoundError,
  createChainlinkPriceSource,
  viemAggregatorReader,
  type AggregatorReader,
  type ChainlinkFeed,
  type ChainlinkPriceSourceOptions,
} from "./chainlink.js";
export { PairUnavailableError, createFallbackPriceSource, isPairUnavailable, type FallbackPriceSourceOptions } from "./sources.js";
export {
  createMirrorPoller,
  cursorKey,
  type MirrorEvent,
  type MirrorPoller,
  type MirrorPollerDeps,
  type MirrorWatch,
} from "./mirror-poller.js";
