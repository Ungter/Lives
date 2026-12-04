// takes / legs persistence used by the executor.
import type { Db } from "../db/client.js";
import { ExitRouteSchema, LegSchema, type Leg, type LegStatus, type TakeStatus } from "../shared/schemas.js";
import type { Amounts } from "./accounting.js";

export class TakeNotFoundError extends Error {
  constructor(takeId: string) {
    super(`take ${takeId} not found`);
    this.name = "TakeNotFoundError";
  }
}

export interface TakeRow {
  id: string;
  status: TakeStatus;
  hcsTopic?: string;
  network: "testnet" | "mainnet";
  updatedAt: string;
}

export async function loadTake(db: Db, takeId: string): Promise<TakeRow> {
  const { rows } = await db.query<{ id: string; status: TakeStatus; hcs_topic: string | null; network: "testnet" | "mainnet"; updated_at: Date }>(
    "SELECT id, status, hcs_topic, network, updated_at FROM takes WHERE id = $1",
    [takeId],
  );
  const r = rows[0];
  if (!r) throw new TakeNotFoundError(takeId);
  return { id: r.id, status: r.status, hcsTopic: r.hcs_topic ?? undefined, network: r.network, updatedAt: r.updated_at.toISOString() };
}

export async function setTakeStatus(db: Db, takeId: string, status: TakeStatus): Promise<void> {
  await db.query(
    `UPDATE takes SET status = $2, updated_at = now(),
            closed_at = CASE WHEN $2 = 'closed' THEN now() ELSE closed_at END
      WHERE id = $1`,
    [takeId, status],
  );
}

interface LegRow {
  id: string;
  venue: string;
  action: string;
  asset: string;
  weight: string;
  amount_usd: string | null;
  reason: string | null;
  gains_if_right: string | null;
  entry_amounts: unknown;
  exit_route: unknown;
  step_ids: string[];
  status: LegStatus;
}

export async function loadLegs(db: Db, takeId: string): Promise<Leg[]> {
  const { rows } = await db.query<LegRow>("SELECT * FROM legs WHERE take_id = $1 ORDER BY created_at, id", [takeId]);
  return rows.map((r) =>
    LegSchema.parse({
      id: r.id,
      venue: r.venue,
      action: r.action,
      asset: r.asset,
      weight: Number(r.weight),
      amountUsd: r.amount_usd === null ? undefined : Number(r.amount_usd),
      reason: r.reason ?? "n/a",
      gainsIfRight: r.gains_if_right ?? "n/a",
      exitRoute: r.exit_route === null ? undefined : ExitRouteSchema.parse(r.exit_route),
      stepIds: r.step_ids,
      status: r.status,
      entryAmounts: r.entry_amounts ?? undefined,
    }),
  );
}

export async function upsertLegs(db: Db, takeId: string, legs: readonly Leg[]): Promise<void> {
  for (const leg of legs) {
    await db.query(
      `INSERT INTO legs (take_id, id, venue, action, asset, weight, amount_usd, reason, gains_if_right, entry_amounts, exit_route, step_ids, status)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       ON CONFLICT (take_id, id) DO UPDATE
          SET venue = EXCLUDED.venue, action = EXCLUDED.action, asset = EXCLUDED.asset, weight = EXCLUDED.weight,
              amount_usd = EXCLUDED.amount_usd, reason = EXCLUDED.reason, gains_if_right = EXCLUDED.gains_if_right,
              exit_route = COALESCE(EXCLUDED.exit_route, legs.exit_route), step_ids = EXCLUDED.step_ids, updated_at = now()`,
      [
        takeId,
        leg.id,
        leg.venue,
        leg.action,
        leg.asset,
        leg.weight,
        leg.amountUsd ?? null,
        leg.reason,
        leg.gainsIfRight,
        leg.entryAmounts ? JSON.stringify(leg.entryAmounts) : null,
        leg.exitRoute ? JSON.stringify(leg.exitRoute) : null,
        leg.stepIds,
        leg.status,
      ],
    );
  }
}

export async function updateLeg(
  db: Db,
  takeId: string,
  legId: string,
  patch: { status?: LegStatus; entryAmounts?: Amounts },
): Promise<void> {
  await db.query(
    `UPDATE legs SET status = COALESCE($3, status), entry_amounts = COALESCE($4::jsonb, entry_amounts), updated_at = now()
      WHERE take_id = $1 AND id = $2`,
    [takeId, legId, patch.status ?? null, patch.entryAmounts ? JSON.stringify(patch.entryAmounts) : null],
  );
}
