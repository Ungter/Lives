// Profile layer (PROPOSAL 6.11): a typed row, always loaded. Hard-rule changes need the owner's confirmation; soft preferences apply directly.
import { withTransaction, type Db, type Queryable } from "../db/client.js";
import { CapsSchema, ProfileSchema, defaultProfile, type Profile } from "../shared/schemas.js";

/**
 * Fields mirrored to the policy layer and the vault: changing any of them is a hard-rule change.
 * Everything else (preferred venues, trim/exit thresholds, trim size) is a soft preference.
 */
export const HARD_RULE_FIELDS = ["riskDial", "maxLeverage", "bannedAssets", "caps", "autonomyThresholdUsd", "maxDrawdownBps"] as const;
export type HardRuleField = (typeof HARD_RULE_FIELDS)[number];
export const SOFT_FIELDS = ["preferredVenues", "tauTrim", "tauExit", "trimPct"] as const;
export type SoftField = (typeof SOFT_FIELDS)[number];

export class OwnerConfirmationRequired extends Error {
  readonly changes: HardRuleField[];
  constructor(changes: HardRuleField[]) {
    super(`hard-rule change needs owner confirmation (ownerSig): ${changes.join(", ")}`);
    this.name = "OwnerConfirmationRequired";
    this.changes = changes;
  }
}

export interface ProfileDiff {
  hard: HardRuleField[];
  soft: SoftField[];
  /** True when any hard-rule field changed: the change is a proposal until the owner confirms. */
  needsOwnerConfirmation: boolean;
}

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

/** Pure diff of two profiles by field class. `bannedAssets` and `preferredVenues` compare as sets. */
export function diffProfile(current: Profile, next: Profile): ProfileDiff {
  const norm = (field: HardRuleField | SoftField, p: Profile): unknown => {
    const v = p[field];
    return Array.isArray(v) ? [...v].sort() : v;
  };
  const hard = HARD_RULE_FIELDS.filter((f) => !same(norm(f, current), norm(f, next)));
  const soft = SOFT_FIELDS.filter((f) => !same(norm(f, current), norm(f, next)));
  return { hard, soft, needsOwnerConfirmation: hard.length > 0 };
}

interface ProfileRow {
  user_id: string;
  risk_dial: number;
  max_leverage: string;
  banned_assets: string[];
  preferred_venues: string[];
  tau_trim: string;
  tau_exit: string;
  trim_pct: string;
  caps: unknown;
  autonomy_threshold_usd: string;
  max_drawdown_bps: number;
  version: number;
  owner_sig: string | null;
}

function fromRow(row: ProfileRow): Profile {
  return ProfileSchema.parse({
    userId: row.user_id,
    riskDial: row.risk_dial,
    maxLeverage: Number(row.max_leverage),
    bannedAssets: row.banned_assets,
    preferredVenues: row.preferred_venues,
    tauTrim: Number(row.tau_trim),
    tauExit: Number(row.tau_exit),
    trimPct: Number(row.trim_pct),
    caps: CapsSchema.parse(row.caps ?? {}),
    autonomyThresholdUsd: Number(row.autonomy_threshold_usd),
    maxDrawdownBps: row.max_drawdown_bps,
    version: row.version,
    ...(row.owner_sig ? { ownerSig: row.owner_sig } : {}),
  });
}

const SELECT = `SELECT user_id, risk_dial, max_leverage, banned_assets, preferred_venues, tau_trim, tau_exit, trim_pct, caps,
  autonomy_threshold_usd, max_drawdown_bps, version, owner_sig FROM profiles WHERE user_id = $1`;

async function readProfile(db: Queryable, userId: string, lock = false): Promise<Profile | undefined> {
  const res = await db.query<ProfileRow>(lock ? `${SELECT} FOR UPDATE` : SELECT, [userId]);
  return res.rows[0] ? fromRow(res.rows[0]) : undefined;
}

/** Profile row for the user, or defaultProfile(userId) when none is saved. */
export async function getProfile(db: Db, userId: string): Promise<Profile> {
  return (await readProfile(db, userId)) ?? defaultProfile(userId);
}

/**
 * Upserts the profile (creating the user row if needed) and bumps `version` (1 on first save).
 * Changing a hard-rule field of an existing profile requires `profile.ownerSig` (presence only: signature verification belongs to the
 * approval flow); without it this throws OwnerConfirmationRequired and nothing is written. Soft changes never need it.
 * Returns the stored profile; `ownerSig` is kept only when a hard rule changed with it.
 */
export async function saveProfile(db: Db, profile: Profile): Promise<Profile> {
  const next = ProfileSchema.parse(profile);
  if (next.tauExit >= next.tauTrim) throw new RangeError(`tauExit (${next.tauExit}) must be below tauTrim (${next.tauTrim})`);
  return withTransaction(db, async (tx) => {
    await tx.query("INSERT INTO users (id) VALUES ($1) ON CONFLICT (id) DO NOTHING", [next.userId]);
    const current = await readProfile(tx, next.userId, true);
    let ownerSig: string | null = null;
    if (current) {
      const diff = diffProfile(current, next);
      if (diff.needsOwnerConfirmation) {
        if (!next.ownerSig?.trim()) throw new OwnerConfirmationRequired(diff.hard);
        ownerSig = next.ownerSig;
      }
    }
    const version = current ? current.version + 1 : 1;
    await tx.query(
      `INSERT INTO profiles (user_id, risk_dial, max_leverage, banned_assets, preferred_venues, tau_trim, tau_exit, trim_pct, caps,
                             autonomy_threshold_usd, max_drawdown_bps, version, owner_sig, updated_at)
       VALUES ($1,$2,$3,$4::text[],$5::text[],$6,$7,$8,$9::jsonb,$10,$11,$12,$13, now())
       ON CONFLICT (user_id) DO UPDATE SET
         risk_dial = EXCLUDED.risk_dial, max_leverage = EXCLUDED.max_leverage, banned_assets = EXCLUDED.banned_assets,
         preferred_venues = EXCLUDED.preferred_venues, tau_trim = EXCLUDED.tau_trim, tau_exit = EXCLUDED.tau_exit,
         trim_pct = EXCLUDED.trim_pct, caps = EXCLUDED.caps, autonomy_threshold_usd = EXCLUDED.autonomy_threshold_usd,
         max_drawdown_bps = EXCLUDED.max_drawdown_bps, version = EXCLUDED.version,
         owner_sig = COALESCE(EXCLUDED.owner_sig, profiles.owner_sig), updated_at = now()`,
      [
        next.userId,
        next.riskDial,
        next.maxLeverage,
        next.bannedAssets,
        next.preferredVenues,
        next.tauTrim,
        next.tauExit,
        next.trimPct,
        JSON.stringify(next.caps),
        next.autonomyThresholdUsd,
        next.maxDrawdownBps,
        version,
        ownerSig,
      ],
    );
    return (await readProfile(tx, next.userId))!;
  });
}
