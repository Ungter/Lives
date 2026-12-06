// The agent's research tools: web search, page fetch, market prices and paid news (x402). `createResearchTools` builds whatever the
// environment supports (no search provider -> no web_search, no X402_NEWS_ENDPOINTS -> no buy_news); the harness (src/llm/models.ts)
// runs them and records each call as an activity step.
import type { Env } from "../../config/env.js";
import type { AgentTool, Clock, PriceSource } from "../../shared/ports.js";
import { fetchPageTool, type FetchPageOptions } from "./fetch-page.js";
import { marketSnapshotTool } from "./market.js";
import { buyNewsTool, type BuyNewsDeps } from "./news.js";
import { searchProviderFromEnv, webSearchTool, type SearchProvider } from "./search.js";

export { buyNewsTool, formatPrice, newsAssetOf, type BoughtNews, type BuyNewsDeps, type BuyNewsInput, type BuyNewsOutput } from "./news.js";
export { fetchPage, fetchPageTool, htmlToText, isPrivateAddress, FetchPageError, type FetchedPage } from "./fetch-page.js";
export { anthropicSearch, braveSearch, tavilySearch, searchProviderFromEnv, webSearchTool, type SearchProvider, type SearchResult } from "./search.js";
export { lookupPrices, marketSnapshot, marketSnapshotTool, toPair } from "./market.js";

export interface ResearchToolsDeps {
  env: Env;
  prices?: PriceSource;
  clock: Pick<Clock, "now">;
  /** Overrides (tests). */
  search?: SearchProvider | null;
  fetch?: FetchPageOptions;
  /** Paid news over x402 (the runtime's paying client and X402_NEWS_ENDPOINTS): adds buy_news when at least one endpoint is set. */
  news?: BuyNewsDeps;
}

export function createResearchTools(deps: ResearchToolsDeps): AgentTool[] {
  const tools: AgentTool[] = [];
  const search = deps.search === undefined ? searchProviderFromEnv(deps.env) : deps.search ?? undefined;
  if (search) tools.push(webSearchTool(search));
  tools.push(fetchPageTool(deps.fetch));
  if (deps.prices) tools.push(marketSnapshotTool(deps.prices, deps.clock));
  if (deps.news && deps.news.endpoints.length > 0) tools.push(buyNewsTool({ clock: deps.clock, ...deps.news }));
  return tools;
}

/** The subset by name, in the given order (missing names are skipped). */
export function pickTools(tools: readonly AgentTool[], names: readonly string[]): AgentTool[] {
  return names.flatMap((n) => tools.filter((t) => t.name === n));
}
