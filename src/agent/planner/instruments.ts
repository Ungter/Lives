// Candidate instruments per exposure (PROPOSAL 6.3 step 1): which catalog instruments may express an exposure at a given risk dial,
// the sign check ("gains if right", step 2), and the static venue/adapter availability check. Quotes and sizing happen in index.ts.
import { findAsset } from "../../catalog/index.js";
import { venueAvailable } from "../../config/networks.js";
import type { VenueAdapter } from "../../shared/ports.js";
import type { Catalog, Exposure, Network, Profile, RiskDial, VenueId } from "../../shared/schemas.js";

export type InstrumentKind = "spot" | "liquidStaking" | "lp" | "lendingYield" | "shortBorrow" | "leverage";

/** The risk-dial table of 6.3: 0 spot only; 1 + liquid staking and LP; 2 + lending yield; 3 + borrowing (shorts, leverage). */
export const INSTRUMENT_MIN_DIAL: Readonly<Record<InstrumentKind, RiskDial>> = {
  spot: 0,
  liquidStaking: 1,
  lp: 1,
  lendingYield: 2,
  shortBorrow: 3,
  leverage: 3,
};

export const ALL_INSTRUMENTS = Object.keys(INSTRUMENT_MIN_DIAL) as InstrumentKind[];

export function allowedInstruments(riskDial: RiskDial): InstrumentKind[] {
  return ALL_INSTRUMENTS.filter((k) => INSTRUMENT_MIN_DIAL[k] <= riskDial);
}

/** Sensitivity of the instrument to the price of the exposure asset: +1 gains when it rises, -1 gains when it falls. */
export const INSTRUMENT_DELTA: Readonly<Record<InstrumentKind, 1 | -1>> = {
  spot: 1,
  liquidStaking: 1,
  lp: 1, // a full-range position keeps ~half the asset: positive, damped
  lendingYield: 1,
  shortBorrow: -1,
  leverage: 1,
};

/** Money-market assets SODAX is assumed to list on Hedera [verify against sodax.moneyMarket reserves before live use]. */
export const SODAX_MONEY_MARKET_ASSETS: readonly string[] = ["USDC", "HBAR"];

/** Borrow-to-sell and leverage loops borrow at most this share of the collateral value (one loop) [verify against Bonzo reserve LTVs]. */
export const MAX_BORROW_LTV = 0.6;

export interface SignCheck {
  ok: boolean;
  text: string;
}

/** Sign check: does the instrument gain when the thesis is right? `exposureSign` +1: the factor rises; -1: it falls. */
export function signCheck(instrument: InstrumentKind, exposureSign: 1 | -1, factor: string, asset: string): SignCheck {
  const delta = INSTRUMENT_DELTA[instrument];
  const ok = delta * exposureSign > 0;
  const texts: Record<InstrumentKind, string> = {
    spot: `Holding ${asset} gains if ${factor} rises: the position appreciates with the asset.`,
    liquidStaking: `HBARX tracks HBAR and accrues staking rewards, so it gains if ${factor} rises (and earns yield meanwhile).`,
    lp: `A ${asset}/USDC position keeps about half of its value in ${asset} and earns swap fees, so it gains (damped) if ${factor} rises.`,
    lendingYield: `Supplying ${asset} keeps full price exposure to ${asset} and adds lending yield, so it gains if ${factor} rises.`,
    shortBorrow: `Borrowing ${asset} and selling it for USDC gains if ${factor} falls: the debt shrinks in USD terms while the proceeds stay in USDC.`,
    leverage: `Looping borrowed USDC into ${asset} amplifies the gain if ${factor} rises (bounded by the leverage cap).`,
  };
  return { ok, text: ok ? texts[instrument] : `${texts[instrument]} Wrong direction for a take where ${factor} ${exposureSign === 1 ? "rises" : "falls"}.` };
}

export interface CandidateSpec {
  /** Stable key: instrument:asset (unique per plan). */
  id: string;
  instrument: InstrumentKind;
  /** Thesis asset and sign this candidate expresses. */
  exposureAsset: string;
  exposureSign: 1 | -1;
  factor: string;
  /** The asset the leg holds (or borrows) and the venue action. */
  asset: string;
  action: string;
  /** Venues that may execute the main step; the evaluator picks the best quote among them. */
  venues: VenueId[];
  reason: string;
  gainsIfRight: string;
  signOk: boolean;
}

export interface RejectedCandidate {
  id: string;
  reason: string;
}

export interface EnumerateArgs {
  exposures: readonly Exposure[];
  riskDial: RiskDial;
  profile: Profile;
  catalog: Catalog;
  adapters: readonly VenueAdapter[];
  network: Network;
  fundingAsset: string;
  /** Tokenized stocks may be offered (STOCKS_ENABLED and the user's signed attestation). Default false: stocks are excluded. */
  allowStocks?: boolean;
}

function adapterFor(adapters: readonly VenueAdapter[], id: VenueId): VenueAdapter | undefined {
  return adapters.find((a) => a.id === id);
}

function supports(adapter: VenueAdapter | undefined, action: string): boolean {
  return Boolean(adapter?.actions.includes(action));
}

/** Lending venue: Bonzo where it exists (testnet), else the SODAX money market (mainnet). */
export function lendingVenue(adapters: readonly VenueAdapter[], network: Network): VenueId | undefined {
  for (const id of ["bonzo", "sodax"] as const) {
    if (venueAvailable(network, id) && supports(adapterFor(adapters, id), "supply")) return id;
  }
  return undefined;
}

/** Aave-style pools (Bonzo) hold WHBAR, not native HBAR; SODAX's money market takes native HBAR. */
export function lendingAsset(venue: VenueId, assetId: string): string {
  return venue === "bonzo" && assetId === "HBAR" ? "WHBAR" : assetId;
}

function lendingListsAsset(venue: VenueId, assetId: string, catalog: Catalog): boolean {
  const asset = findAsset(catalog, assetId);
  if (!asset?.venues.includes(venue)) return false;
  return venue !== "sodax" || SODAX_MONEY_MARKET_ASSETS.includes(assetId);
}

export function enumerateCandidates(args: EnumerateArgs): { candidates: CandidateSpec[]; rejected: RejectedCandidate[] } {
  const { catalog, adapters, network, profile } = args;
  const allowed = new Set(allowedInstruments(args.riskDial));
  const candidates = new Map<string, CandidateSpec>();
  const rejected: RejectedCandidate[] = [];
  const lender = lendingVenue(adapters, network);
  const banned = new Set(profile.bannedAssets);

  const add = (instrument: InstrumentKind, exposure: { sign: 1 | -1; factor: string; asset: string }, asset: string, action: string, venues: VenueId[], reason: string) => {
    const id = `${instrument}:${asset}`;
    const sign = signCheck(instrument, exposure.sign, exposure.factor, asset);
    if (!sign.ok) {
      rejected.push({ id, reason: `sign check failed: ${sign.text}` });
      return;
    }
    if (banned.has(asset)) {
      rejected.push({ id, reason: `${asset} is banned by the profile` });
      return;
    }
    if (candidates.has(id)) return;
    candidates.set(id, { id, instrument, exposureAsset: exposure.asset, exposureSign: exposure.sign, factor: exposure.factor, asset, action, venues, reason, gainsIfRight: sign.text, signOk: true });
  };

  for (const exposure of args.exposures) {
    for (const assetId of exposure.assets) {
      const asset = findAsset(catalog, assetId);
      if (!asset) {
        rejected.push({ id: `*:${assetId}`, reason: `${assetId} is not in the ${network} catalog` });
        continue;
      }
      if (asset.kind === "stock" && !args.allowStocks) {
        rejected.push({ id: `*:${assetId}`, reason: `${assetId} is a tokenized stock: it needs STOCKS_ENABLED and a signed jurisdiction attestation (stocksEligible) for this account` });
        continue;
      }
      const ex = { sign: exposure.sign, factor: exposure.factor, asset: assetId };
      const isHbarLike = assetId === "HBAR" || assetId === "WHBAR";

      for (const instrument of ALL_INSTRUMENTS) {
        const id = `${instrument}:${assetId}`;
        if (!allowed.has(instrument)) continue;
        // sign check first so mismatches show up in the diagnostics
        switch (instrument) {
          case "spot": {
            if (assetId === args.fundingAsset) break;
            const venues = (["saucerswap_v2", "saucerswap_v1", "sodax"] as const).filter(
              (v) => asset.venues.includes(v) && venueAvailable(network, v) && supports(adapterFor(adapters, v), "swap"),
            );
            if (venues.length === 0) {
              rejected.push({ id, reason: `no swap venue for ${assetId} on ${network}` });
              break;
            }
            add("spot", ex, assetId, "swap", venues, `Spot ${assetId} is the direct way to hold the "${exposure.factor}" exposure.`);
            break;
          }
          case "liquidStaking": {
            if (!(isHbarLike || assetId === "HBARX")) break;
            const hbarx = findAsset(catalog, "HBARX");
            if (!hbarx || !venueAvailable(network, "stader") || !supports(adapterFor(adapters, "stader"), "stake")) {
              rejected.push({ id: `liquidStaking:${assetId}`, reason: `Stader HBARX staking is not available on ${network}` });
              break;
            }
            add("liquidStaking", ex, "HBARX", "stake", ["stader"], `Staking HBAR for HBARX keeps the HBAR exposure and earns staking rewards.`);
            break;
          }
          case "lp": {
            const usdc = findAsset(catalog, "USDC");
            const v2 = adapterFor(adapters, "saucerswap_v2");
            if (asset.kind === "stable" || assetId === "WHBAR" || !asset.venues.includes("saucerswap_v2") || !usdc?.venues.includes("saucerswap_v2")) break;
            if (!supports(v2, "addLiquidity")) {
              rejected.push({ id, reason: "SaucerSwap V2 liquidity provision is not available" });
              break;
            }
            add("lp", ex, assetId, "addLiquidity", ["saucerswap_v2"], `A ${assetId}/USDC position on SaucerSwap V2 earns fees while keeping part of the ${assetId} exposure.`);
            break;
          }
          case "lendingYield": {
            if (asset.kind === "stable" && assetId !== "USDC") break;
            if (!lender) break;
            const held = lendingAsset(lender, assetId);
            if (!lendingListsAsset(lender, held, catalog)) break;
            add("lendingYield", ex, held, "supply", [lender], `Supplying ${held} to ${lender} earns lending yield on top of the ${assetId} exposure.`);
            break;
          }
          case "shortBorrow": {
            if (assetId === "USDC") break;
            const held = lender ? lendingAsset(lender, assetId) : assetId;
            if (!lender || !lendingListsAsset(lender, held, catalog) || !lendingListsAsset(lender, "USDC", catalog) || !supports(adapterFor(adapters, lender), "borrow")) {
              if (exposure.sign === -1) rejected.push({ id, reason: `no lending venue can borrow ${assetId} against USDC on ${network}` });
              break;
            }
            add("shortBorrow", ex, held, "borrow", [lender], `Borrow ${held} against USDC collateral and sell it to express the bearish "${exposure.factor}" view.`);
            break;
          }
          case "leverage": {
            if (profile.maxLeverage <= 1 || assetId === "USDC" || exposure.sign !== 1) break;
            const held = lender ? lendingAsset(lender, assetId) : assetId;
            if (!lender || !lendingListsAsset(lender, held, catalog) || !lendingListsAsset(lender, "USDC", catalog) || !supports(adapterFor(adapters, lender), "borrow")) break;
            add("leverage", ex, held, "leverage", [lender], `Loop borrowed USDC into ${held} (up to ${profile.maxLeverage}x) to amplify the "${exposure.factor}" exposure.`);
            break;
          }
        }
      }
    }
  }
  return { candidates: [...candidates.values()].sort((a, b) => a.id.localeCompare(b.id)), rejected };
}
