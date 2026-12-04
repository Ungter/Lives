// executions table access with idempotency (PROPOSAL 6.4 / 9): a unique idempotency_key plus SELECT ... FOR UPDATE, so a
// retried or concurrent step is claimed by exactly one caller and a step that may have been sent is never sent again.
import type { Db } from "../db/client.js";
import { withTransaction } from "../db/client.js";
import { JsonObjectSchema, type JsonObject, type PlanStep, type StepStatus } from "../shared/schemas.js";

export interface ExecutionRow {
  id: number;
  takeId: string;
  stepId: string;
  idempotencyKey: string;
  txId?: string;
  kind: PlanStep["kind"];
  status: StepStatus;
  dryRun: boolean;
  receipt?: JsonObject;
  error?: string;
}

/** What the caller must do after claiming a key. */
export type ClaimAction =
  /** First attempt (or a safe re-attempt): do the work. */
  | "run"
  /** Already finished (settled, failed after sending, compensated, skipped): return the stored result, send nothing. */
  | "reuse"
  /** A transaction was submitted earlier and its outcome is unknown: look it up, do not send again. */
  | "reconcile";

export interface ClaimInput {
  takeId: string;
  stepId: string;
  key: string;
  kind: PlanStep["kind"];
  dryRun: boolean;
}

interface RawRow {
  id: string | number;
  take_id: string;
  step_id: string;
  idempotency_key: string;
  tx_id: string | null;
  kind: PlanStep["kind"];
  status: StepStatus;
  dry_run: boolean;
  receipt: unknown;
  error: string | null;
}

function toRow(r: RawRow): ExecutionRow {
  const receipt = JsonObjectSchema.safeParse(r.receipt);
  return {
    id: Number(r.id),
    takeId: r.take_id,
    stepId: r.step_id,
    idempotencyKey: r.idempotency_key,
    txId: r.tx_id ?? undefined,
    kind: r.kind,
    status: r.status,
    dryRun: r.dry_run,
    receipt: receipt.success ? receipt.data : undefined,
    error: r.error ?? undefined,
  };
}

export function decideClaim(row: Pick<ExecutionRow, "status" | "dryRun" | "txId">, dryRun: boolean): ClaimAction {
  switch (row.status) {
    case "settled":
      // A dry-run "settled" never happens (dry runs end as "simulated"), but a live run supersedes a dry-run row.
      return row.dryRun && !dryRun ? "run" : "reuse";
    case "simulated":
      return "run";
    case "submitted":
      return dryRun ? "reuse" : "reconcile";
    case "failed":
      // Failed without a transaction (simulation, policy, build): safe to try again. Failed on chain: final.
      return row.txId ? "reuse" : "run";
    case "pending":
      return "run";
    case "compensated":
    case "skipped":
      return "reuse";
  }
}

export interface Ledger {
  claim(input: ClaimInput): Promise<{ row: ExecutionRow; action: ClaimAction }>;
  /** pending -> submitted with the transaction ID stored before sending. Returns undefined when another caller already did it. */
  markSubmitted(key: string, txId: string | undefined, receipt?: JsonObject): Promise<ExecutionRow | undefined>;
  /** submitted -> pending for a transaction that provably never executed (its ID expired). */
  resetToPending(key: string): Promise<void>;
  update(key: string, patch: { status: StepStatus; txId?: string; receipt?: JsonObject; error?: string | null; dryRun?: boolean }): Promise<ExecutionRow>;
  get(key: string): Promise<ExecutionRow | undefined>;
  forTake(takeId: string): Promise<ExecutionRow[]>;
}

export function createLedger(db: Db): Ledger {
  return {
    async claim(input) {
      return withTransaction(db, async (tx) => {
        await tx.query(
          `INSERT INTO executions (take_id, step_id, idempotency_key, kind, status, dry_run)
           VALUES ($1, $2, $3, $4, 'pending', $5)
           ON CONFLICT (idempotency_key) DO NOTHING`,
          [input.takeId, input.stepId, input.key, input.kind, input.dryRun],
        );
        const { rows } = await tx.query<RawRow>("SELECT * FROM executions WHERE idempotency_key = $1 FOR UPDATE", [input.key]);
        const existing = rows[0];
        if (!existing) throw new Error(`executions row for ${input.key} vanished`);
        let row = toRow(existing);
        if (row.takeId !== input.takeId) throw new Error(`idempotency key ${input.key} belongs to take ${row.takeId}`);
        const action = decideClaim(row, input.dryRun);
        if (action === "run") {
          const { rows: updated } = await tx.query<RawRow>(
            `UPDATE executions
                SET status = 'pending', dry_run = $2, tx_id = NULL, error = NULL, receipt = NULL, updated_at = now()
              WHERE idempotency_key = $1 RETURNING *`,
            [input.key, input.dryRun],
          );
          row = toRow(updated[0]!);
        }
        return { row, action };
      });
    },

    async markSubmitted(key, txId, receipt) {
      // Atomic compare-and-set: of several concurrent callers exactly one moves pending -> submitted and may send.
      const { rows } = await db.query<RawRow>(
        `UPDATE executions
            SET status = 'submitted', tx_id = $2, receipt = COALESCE($3::jsonb, receipt), updated_at = now()
          WHERE idempotency_key = $1 AND status = 'pending' AND dry_run = false
          RETURNING *`,
        [key, txId ?? null, receipt ? JSON.stringify(receipt) : null],
      );
      return rows[0] ? toRow(rows[0]) : undefined;
    },

    async resetToPending(key) {
      await db.query(
        "UPDATE executions SET status = 'pending', tx_id = NULL, error = NULL, updated_at = now() WHERE idempotency_key = $1 AND status = 'submitted'",
        [key],
      );
    },

    async update(key, patch) {
      const { rows } = await db.query<RawRow>(
        `UPDATE executions
            SET status = $2,
                tx_id = COALESCE($3, tx_id),
                receipt = COALESCE($4::jsonb, receipt),
                error = $5,
                dry_run = COALESCE($6, dry_run),
                updated_at = now()
          WHERE idempotency_key = $1 RETURNING *`,
        [key, patch.status, patch.txId ?? null, patch.receipt ? JSON.stringify(patch.receipt) : null, patch.error ?? null, patch.dryRun ?? null],
      );
      if (!rows[0]) throw new Error(`no executions row for ${key}`);
      return toRow(rows[0]);
    },

    async get(key) {
      const { rows } = await db.query<RawRow>("SELECT * FROM executions WHERE idempotency_key = $1", [key]);
      return rows[0] ? toRow(rows[0]) : undefined;
    },

    async forTake(takeId) {
      const { rows } = await db.query<RawRow>("SELECT * FROM executions WHERE take_id = $1 ORDER BY id", [takeId]);
      return rows.map(toRow);
    },
  };
}

/** Age in seconds of a transaction ID's valid-start time (`0.0.N@sec.nanos`), or undefined when it does not parse. */
export function txIdAgeSec(txId: string, nowMs: number): number | undefined {
  const m = /@(\d+)\.\d+$/.exec(txId);
  return m ? nowMs / 1000 - Number(m[1]) : undefined;
}
