// S7: which takes get the deleverage variant of the rule module (PROPOSAL 6.8 last paragraph, 6.18), and the runtime pieces that size and
// commit its route. Pure parts first; `createDeleverageConfig` is the glue over a take lookup and the flash planner.
import type { Address } from "viem";
import { planDeleverageRoute } from "../flash/deleverage.js";
import type { FlashDeps } from "../flash/deps.js";
import type { Leg, Profile } from "../shared/schemas.js";
import type { DeleverageConfig, DeleverageIntent } from "./service.js";

export interface DeleverageOptions {
  /** The health factor a deleverage restores (default 1.5). */
  targetHealthFactor?: number;
  slippageBps?: number;
}

const BORROW_ACTIONS = new Set(["borrow", "leverage", "leverageloop"]);
const SUPPLY_ACTIONS = new Set(["supply", "deposit", "lend"]);
const norm = (s: string) => s.replace(/[^a-z]/gi, "").toLowerCase();

/** The effective risk dial of a take: its override, else the owner's profile. */
export const effectiveRiskDial = (take: { riskDialOverride?: number }, profile: Pick<Profile, "riskDial">): number => take.riskDialOverride ?? profile.riskDial;

/**
 * A take qualifies when its risk dial is 3 (borrowing allowed) and one of its legs sits on Bonzo, the only venue where a position can be
 * liquidated and a flash deleverage can cut it. The debt asset is the Bonzo borrow leg's (USDC when the legs do not name it), the collateral
 * the supply leg's (HBAR, which Bonzo lends as WHBAR, by default).
 */
export function deleverageIntentFor(take: { legs: readonly Leg[]; riskDialOverride?: number }, profile: Pick<Profile, "riskDial">, options: DeleverageOptions = {}): DeleverageIntent | undefined {
  if (effectiveRiskDial(take, profile) < 3) return undefined;
  const bonzo = take.legs.filter((l) => l.venue === "bonzo" && l.status !== "failed");
  if (bonzo.length === 0) return undefined;
  const borrow = bonzo.find((l) => BORROW_ACTIONS.has(norm(l.action)));
  const supply = bonzo.find((l) => SUPPLY_ACTIONS.has(norm(l.action)));
  const debtAsset = borrow?.asset ?? "USDC";
  const collateralAsset = supply?.asset ?? "HBAR";
  if (norm(debtAsset) === norm(collateralAsset)) return undefined;
  return { debtAsset, collateralAsset, targetHealthFactor: options.targetHealthFactor ?? 1.5, ...(options.slippageBps !== undefined ? { slippageBps: options.slippageBps } : {}) };
}

export interface DeleverageWiring extends DeleverageOptions {
  factory: Address;
  vault: Address;
  /** The take as the repository stores it (legs, risk dial override, owner). */
  loadTake(takeId: string): Promise<{ legs: readonly Leg[]; riskDialOverride?: number; userId: string } | undefined>;
  profileFor(userId: string): Promise<Pick<Profile, "riskDial">>;
  flash: FlashDeps;
}

/** `RuleServiceDeps.deleverage`: the intent from the stored take, and a route sized from the vault's position through the flash client. */
export function createDeleverageConfig(w: DeleverageWiring): DeleverageConfig {
  return {
    factory: w.factory,
    async intent(takeId) {
      const take = await w.loadTake(takeId);
      if (!take) return undefined;
      return deleverageIntentFor(take, await w.profileFor(take.userId), w);
    },
    async plan(_takeId, intent, triggerLevel) {
      const planned = await planDeleverageRoute(w.flash, {
        vault: w.vault,
        debtAsset: intent.debtAsset,
        collateralAsset: intent.collateralAsset,
        triggerLevel,
        targetHealthFactor: intent.targetHealthFactor,
        ...(intent.slippageBps !== undefined ? { slippageBps: intent.slippageBps } : {}),
      });
      return planned.route;
    },
  };
}
