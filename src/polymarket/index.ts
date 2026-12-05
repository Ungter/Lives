// Polymarket legs on breaking news, funded from Hedera via SODAX (N12, mainnet, eligibility-gated). Entry module: see docs/modules.md.
export * from "./types.js";
export { MAX_KELLY_K, evaluateEdge, feePerShare, sizeOrder, type EdgeResult, type SideQuote, type SizeInput, type SizeResult } from "./edge.js";
export { GammaMarketSchema, applyFilters, createGammaClient, daysToResolution, filterMarket, parseGammaMarket, type GammaClient, type MarketFilters, type RejectedMarket } from "./gamma.js";
export { NO_MARKET, buildForecastPrompt, createLlmMatchReviewer, forecastFacts, forecastProbability, matchMarket, type Forecast, type ForecastFacts, type MatchResult } from "./forecast.js";
export { polymarketGateRules, polymarketOrderRules, readOrderParams, type PolyRule, type PolymarketPolicyConfig } from "./policy.js";
export { createClobReader, createClobTrader, createDryRunTrader, parseBook, roundToTick, type ClobClientBundle, type ClobClientLike, type ClobTraderOptions } from "./clob.js";
export { parseUserMessage, startUserStream, type StreamEvent, type UserStream, type UserStreamOptions, type WebSocketLike } from "./stream.js";
export { checkGeoblock, createEligibilityGate, type EligibilityGate } from "./eligibility.js";
export { bridgeEnvelope, polyCancelEnvelope, polyFillEnvelope, polyOrderEnvelope, polyRedeemEnvelope } from "./envelopes.js";
export { POLYGON_CONTRACTS, buildRedeemCall, readResolution, type RedeemCall, type RedeemPort, type Resolution } from "./redeem.js";
export { SODAX_POLYGON_CHAIN, USDC_POLYGON, createPolyBridgeClient, createViemPolygonWallet, type PolyBridgeClient, type PolygonWallet } from "./bridge.js";
export { createFloatManager, planFloat, targetUsd, validateFloatConfig, type FloatAction, type FloatConfig, type FloatManager, type FloatManagerDeps, type FloatState, type WithdrawPort } from "./float.js";
export { createMemoryPolyStore, createPgPolyStore, OPEN_ORDER_STATUSES } from "./store.js";
export { createPolymarketService, type DiscoverResult, type EventInput, type PolyEvaluation, type PolymarketConfig, type PolymarketDeps, type PolymarketService, type TradeOutcome } from "./service.js";
export { POLYMARKET_STEP_ACTION, StepParams, zeroQuote } from "./step.js";
export { createPolymarketAdapter } from "./adapter.js";
export { floatConfigFromEnv, polymarketBaseFromEnv, polymarketServiceConfig, type PolymarketBase } from "./config.js";
