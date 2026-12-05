// Eligibility (PROPOSAL 6.19): Polymarket blocks new positions from restricted jurisdictions. The feature is on only when
// POLYMARKET_ENABLED=1 AND `GET https://polymarket.com/api/geoblock` says this machine's egress is not blocked. Plain fetch, never a VPN or proxy.
// Any failure to check counts as not eligible (fail closed).
import { z } from "zod";
import { fetchJson } from "../lib/http.js";
import type { Eligibility } from "./types.js";

export const GEOBLOCK_URL = "https://polymarket.com/api/geoblock";

const GeoSchema = z.object({ blocked: z.boolean(), ip: z.string().optional(), country: z.string().optional(), region: z.string().optional() }).passthrough();

export async function checkGeoblock(options: { url?: string; fetchImpl?: typeof fetch; now?: () => number } = {}): Promise<Eligibility> {
  const checkedAt = (options.now ?? Date.now)();
  try {
    const geo = GeoSchema.parse(await fetchJson<unknown>(options.url ?? GEOBLOCK_URL, { timeoutMs: 8_000, retries: 1, ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}) }));
    return {
      eligible: !geo.blocked,
      reason: geo.blocked ? `blocked (${geo.country ?? "?"}${geo.region ? `/${geo.region}` : ""})` : "ok",
      ...(geo.country ? { country: geo.country } : {}),
      ...(geo.region ? { region: geo.region } : {}),
      checkedAt,
    };
  } catch (err) {
    return { eligible: false, reason: `geoblock check failed: ${err instanceof Error ? err.message.slice(0, 120) : "error"}`, checkedAt };
  }
}

export interface EligibilityGate {
  /** The policy engine's `eligible`: enabled AND not geoblocked (cached). */
  eligible(): Promise<boolean>;
  status(): Promise<Eligibility>;
}

/** Caches a positive or negative verdict for `ttlMs` (default 10 min). `enabled` false never calls the network. */
export function createEligibilityGate(options: { enabled: boolean; check?: () => Promise<Eligibility>; ttlMs?: number; now?: () => number }): EligibilityGate {
  const now = options.now ?? Date.now;
  const check = options.check ?? (() => checkGeoblock({ now }));
  const ttl = options.ttlMs ?? 600_000;
  let cached: Eligibility | undefined;
  const status = async (): Promise<Eligibility> => {
    if (!options.enabled) return { eligible: false, reason: "POLYMARKET_ENABLED is not set", checkedAt: now() };
    if (cached && now() - cached.checkedAt < ttl) return cached;
    cached = await check();
    return cached;
  };
  return { status, eligible: async () => (await status()).eligible };
}
