// Persistence of rule modules (PROPOSAL 6.8): the `kill_conditions.enforcement` / `module_address` columns and the `rule_modules` table.
// The pg store is the real one; the memory store backs tests and the CLI's `--memory` dry runs.
import type { Db } from "../db/client.js";
import { KillConditionSchema, type KillCondition } from "../shared/schemas.js";

export interface StoredCondition {
  id: string;
  condition: KillCondition;
  status: "active" | "triggered" | "cleared";
  enforcement: "onchain" | "offchain";
  moduleAddress?: string;
}

export interface RuleModuleRow {
  /** Lowercase 0x address of the clone. */
  address: string;
  takeId: string;
  /** The clone code hash the owner approved. */
  codehash: string;
  /** Which audited template the module is a clone of. */
  templateId: string;
  testReportUri?: string;
  halmosReportUri?: string;
  halmosHash?: string;
  /** S3 (contract factory): the generated unit/fuzz test report, the audit report, the runtime code's sha256 and the job that built the module. */
  testHash?: string;
  auditReportUri?: string;
  auditHash?: string;
  codeHash?: string;
  factoryJobId?: string;
}

/** What the schedule keeper (schedule.ts) reads about a module: the database's view of its take and of its HSS self-schedule. */
export interface RuleScheduleRow {
  takeId: string;
  address: string;
  /** `takes.status` (open, partial, closed, ...), undefined when the take row is gone. */
  takeStatus?: string;
  /** The second (epoch ms) the module booked its next poke for, as last read from the chain. */
  scheduleNext?: number;
  /** The pending HSS schedule's EVM address. */
  scheduleAddress?: string;
  /** Schedules the module has booked / of which SCHEDULE_ARMED has been published. */
  scheduleCount: number;
  publishedCount: number;
  scheduleStatus?: string;
  lastPokeAt?: number;
}

/** Fields of a module's schedule record; `null` clears one, `undefined` leaves it. */
export interface RuleSchedulePatch {
  next?: number | null;
  scheduleAddress?: string | null;
  count?: number;
  publishedCount?: number;
  status?: string | null;
  lastPokeAt?: number | null;
  checkedAt?: number;
}

export interface RuleStore {
  /** Modules the schedule keeper looks at: those of open takes, and every module whose schedule record is not closed yet. */
  scheduleRows(): Promise<RuleScheduleRow[]>;
  recordSchedule(address: string, patch: RuleSchedulePatch): Promise<void>;
  /** Every kill condition of the take, oldest first. */
  conditions(takeId: string): Promise<StoredCondition[]>;
  /** Marks conditions as enforced on-chain by `moduleAddress`. */
  markOnchain(takeId: string, assignments: readonly { id: string; moduleAddress: string }[]): Promise<void>;
  /** The take's on-chain conditions went off: status triggered. */
  markTriggered(takeId: string): Promise<void>;
  /** S3: the factory rejected the take's rule, so its conditions stay with the off-chain watcher (`enforcement = 'offchain'`, no module). */
  markOffchain(takeId: string): Promise<void>;
  upsertModule(row: RuleModuleRow): Promise<void>;
  moduleOf(takeId: string): Promise<RuleModuleRow | undefined>;
  /** Takes with a registered module that are still open (the keeper's work list). */
  openModules(): Promise<{ takeId: string; address: string }[]>;
}

export function createPgRuleStore(db: Db): RuleStore {
  return {
    async conditions(takeId) {
      const { rows } = await db.query<{ id: string; params: unknown; status: StoredCondition["status"]; enforcement: StoredCondition["enforcement"]; module_address: string | null }>(
        "SELECT id, params, status, enforcement, module_address FROM kill_conditions WHERE take_id = $1 ORDER BY id",
        [takeId],
      );
      const out: StoredCondition[] = [];
      for (const r of rows) {
        const parsed = KillConditionSchema.safeParse(r.params);
        if (!parsed.success) continue;
        out.push({ id: String(r.id), condition: parsed.data, status: r.status, enforcement: r.enforcement, ...(r.module_address ? { moduleAddress: r.module_address } : {}) });
      }
      return out;
    },

    async markOnchain(takeId, assignments) {
      for (const a of assignments) {
        await db.query("UPDATE kill_conditions SET enforcement = 'onchain', module_address = $3 WHERE take_id = $1 AND id = $2", [takeId, a.id, a.moduleAddress.toLowerCase()]);
      }
    },

    async markTriggered(takeId) {
      await db.query("UPDATE kill_conditions SET status = 'triggered', triggered_at = now() WHERE take_id = $1 AND enforcement = 'onchain' AND status = 'active'", [takeId]);
    },

    async markOffchain(takeId) {
      await db.query("UPDATE kill_conditions SET enforcement = 'offchain', module_address = NULL WHERE take_id = $1 AND status = 'active'", [takeId]);
      },

      async upsertModule(row) {
        // the S2 proof references are replaced as before; the S3 columns keep what an earlier write stored when this one has none (the
        // installer re-upserts without them)
        await db.query(
        `INSERT INTO rule_modules (address, take_id, codehash, template_id, test_report_uri, halmos_report_uri, halmos_hash,
                                     test_hash, audit_report_uri, audit_hash, code_hash, factory_job_id)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
         ON CONFLICT (address) DO UPDATE
            SET take_id = EXCLUDED.take_id, codehash = EXCLUDED.codehash, template_id = EXCLUDED.template_id,
                test_report_uri = EXCLUDED.test_report_uri, halmos_report_uri = EXCLUDED.halmos_report_uri, halmos_hash = EXCLUDED.halmos_hash,
                test_hash = COALESCE(EXCLUDED.test_hash, rule_modules.test_hash),
                audit_report_uri = COALESCE(EXCLUDED.audit_report_uri, rule_modules.audit_report_uri),
                audit_hash = COALESCE(EXCLUDED.audit_hash, rule_modules.audit_hash),
                code_hash = COALESCE(EXCLUDED.code_hash, rule_modules.code_hash),
                factory_job_id = COALESCE(EXCLUDED.factory_job_id, rule_modules.factory_job_id)`,
        [
          row.address.toLowerCase(),
          row.takeId,
          row.codehash,
          row.templateId,
          row.testReportUri ?? null,
          row.halmosReportUri ?? null,
          row.halmosHash ?? null,
          row.testHash ?? null,
          row.auditReportUri ?? null,
          row.auditHash ?? null,
          row.codeHash ?? null,
          row.factoryJobId ?? null,
        ],
      );
    },

    async moduleOf(takeId) {
      const { rows } = await db.query<{
        address: string;
        take_id: string;
          codehash: string;
        template_id: string | null;
        test_report_uri: string | null;
        halmos_report_uri: string | null;
        halmos_hash: string | null;
        test_hash: string | null;
        audit_report_uri: string | null;
        audit_hash: string | null;
        code_hash: string | null;
        factory_job_id: string | null;
      }>(
        `SELECT address, take_id, codehash, template_id, test_report_uri, halmos_report_uri, halmos_hash, test_hash, audit_report_uri, audit_hash, code_hash, factory_job_id
           FROM rule_modules WHERE take_id = $1 ORDER BY created_at DESC LIMIT 1`,
        [takeId],
      );
      const r = rows[0];
      if (!r) return undefined;
      return {
        address: r.address,
        takeId: r.take_id,
        codehash: r.codehash,
        templateId: r.template_id ?? "",
        ...(r.test_report_uri ? { testReportUri: r.test_report_uri } : {}),
        ...(r.halmos_report_uri ? { halmosReportUri: r.halmos_report_uri } : {}),
        ...(r.halmos_hash ? { halmosHash: r.halmos_hash } : {}),
          ...(r.test_hash ? { testHash: r.test_hash } : {}),
          ...(r.audit_report_uri ? { auditReportUri: r.audit_report_uri } : {}),
        ...(r.audit_hash ? { auditHash: r.audit_hash } : {}),
          ...(r.code_hash ? { codeHash: r.code_hash } : {}),
        ...(r.factory_job_id ? { factoryJobId: r.factory_job_id } : {}),
      };
    },

    async openModules() {
      const { rows } = await db.query<{ take_id: string; address: string }>(
        `SELECT rm.take_id, rm.address FROM rule_modules rm JOIN takes t ON t.id = rm.take_id WHERE t.status IN ('open', 'partial') ORDER BY rm.created_at`,
      );
      return rows.map((r) => ({ takeId: r.take_id, address: r.address }));
    },

      async scheduleRows() {
        const { rows } = await db.query<{
          take_id: string;
          address: string;
          take_status: string | null;
          schedule_next: Date | null;
          schedule_address: string | null;
          schedule_count: number;
          schedule_published_count: number;
          schedule_status: string | null;
          last_poke_at: Date | null;
        }>(
          `SELECT rm.take_id, rm.address, t.status AS take_status, rm.schedule_next, rm.schedule_address, rm.schedule_count,
                  rm.schedule_published_count, rm.schedule_status, rm.last_poke_at
             FROM rule_modules rm LEFT JOIN takes t ON t.id = rm.take_id
            WHERE t.status IN ('open', 'partial') OR rm.schedule_status IS DISTINCT FROM 'closed'
            ORDER BY rm.created_at`,
        );
        return rows.map((r) => ({
          takeId: r.take_id,
          address: r.address,
          ...(r.take_status ? { takeStatus: r.take_status } : {}),
          ...(r.schedule_next ? { scheduleNext: r.schedule_next.getTime() } : {}),
          ...(r.schedule_address ? { scheduleAddress: r.schedule_address } : {}),
          scheduleCount: r.schedule_count,
          publishedCount: r.schedule_published_count,
          ...(r.schedule_status ? { scheduleStatus: r.schedule_status } : {}),
          ...(r.last_poke_at ? { lastPokeAt: r.last_poke_at.getTime() } : {}),
        }));
      },

      async recordSchedule(address, patch) {
        const sets: string[] = [];
        const values: unknown[] = [address.toLowerCase()];
        const set = (column: string, value: unknown): void => {
          values.push(value);
          sets.push(`${column} = $${values.length}`);
        };
        const ts = (ms: number | null): Date | null => (ms === null ? null : new Date(ms));
        if (patch.next !== undefined) set("schedule_next", ts(patch.next));
        if (patch.scheduleAddress !== undefined) set("schedule_address", patch.scheduleAddress?.toLowerCase() ?? null);
        if (patch.count !== undefined) set("schedule_count", patch.count);
        if (patch.publishedCount !== undefined) set("schedule_published_count", patch.publishedCount);
        if (patch.status !== undefined) set("schedule_status", patch.status);
        if (patch.lastPokeAt !== undefined) set("last_poke_at", ts(patch.lastPokeAt));
        if (patch.checkedAt !== undefined) set("schedule_checked_at", ts(patch.checkedAt));
        if (sets.length === 0) return;
        await db.query(`UPDATE rule_modules SET ${sets.join(", ")} WHERE address = $1`, values);
      },
    };
}

export interface MemoryRuleStore extends RuleStore {
  modules: Map<string, RuleModuleRow>;
  /** The schedule records by module address (lowercase). */
  schedules: Map<string, Omit<RuleScheduleRow, "takeId" | "address">>;
  /** `takes.status` by take id; a module whose take is not listed counts as open. */
  takeStatus: Map<string, string>;
}

export function createMemoryRuleStore(seed: Record<string, readonly KillCondition[]> = {}): MemoryRuleStore {
  const rows = new Map<string, StoredCondition[]>();
  let next = 1;
  for (const [takeId, conditions] of Object.entries(seed)) {
    rows.set(takeId, conditions.map((condition) => ({ id: String(next++), condition, status: "active", enforcement: "offchain" })));
  }
  const modules = new Map<string, RuleModuleRow>();
  const schedules = new Map<string, Omit<RuleScheduleRow, "takeId" | "address">>();
  const takeStatus = new Map<string, string>();
  return {
    modules,
    schedules,
    takeStatus,
    async scheduleRows() {
      return [...modules.values()]
        .map((m) => ({ takeId: m.takeId, address: m.address, takeStatus: takeStatus.get(m.takeId) ?? "open", scheduleCount: 0, publishedCount: 0, ...(schedules.get(m.address) ?? {}) }))
        .filter((r) => r.takeStatus === "open" || r.takeStatus === "partial" || r.scheduleStatus !== "closed");
    },
    async recordSchedule(address, patch) {
      const key = address.toLowerCase();
      const cur = { scheduleCount: 0, publishedCount: 0, ...(schedules.get(key) ?? {}) } as Omit<RuleScheduleRow, "takeId" | "address">;
      const next: Omit<RuleScheduleRow, "takeId" | "address"> = { ...cur };
      if (patch.next === null) delete next.scheduleNext;
      else if (patch.next !== undefined) next.scheduleNext = patch.next;
      if (patch.scheduleAddress === null) delete next.scheduleAddress;
      else if (patch.scheduleAddress !== undefined) next.scheduleAddress = patch.scheduleAddress.toLowerCase();
      if (patch.count !== undefined) next.scheduleCount = patch.count;
      if (patch.publishedCount !== undefined) next.publishedCount = patch.publishedCount;
      if (patch.status === null) delete next.scheduleStatus;
      else if (patch.status !== undefined) next.scheduleStatus = patch.status;
      if (patch.lastPokeAt === null) delete next.lastPokeAt;
      else if (patch.lastPokeAt !== undefined) next.lastPokeAt = patch.lastPokeAt;
      schedules.set(key, next);
    },
    async conditions(takeId) {
      return (rows.get(takeId) ?? []).map((r) => ({ ...r }));
    },
    async markOnchain(takeId, assignments) {
      for (const r of rows.get(takeId) ?? []) {
        const hit = assignments.find((a) => a.id === r.id);
        if (hit) {
          r.enforcement = "onchain";
          r.moduleAddress = hit.moduleAddress.toLowerCase();
        }
      }
    },
    async markTriggered(takeId) {
      for (const r of rows.get(takeId) ?? []) if (r.enforcement === "onchain" && r.status === "active") r.status = "triggered";
    },
    async markOffchain(takeId) {
      for (const r of rows.get(takeId) ?? []) {
          if (r.status !== "active") continue;
        r.enforcement = "offchain";
        delete r.moduleAddress;
      }
    },
    async upsertModule(row) {
      const key = row.address.toLowerCase();
      const before = modules.get(key);
      // like the pg store: the S2 proof references are replaced, the S3 fields survive a write that has none
      const keep = before ? Object.fromEntries((["testHash", "auditReportUri", "auditHash", "codeHash", "factoryJobId"] as const).filter((k) => before[k] !== undefined && row[k] === undefined).map((k) => [k, before[k]])) : {};
      modules.set(key, { ...keep, ...row, address: key });
    },
    async moduleOf(takeId) {
      return [...modules.values()].reverse().find((m) => m.takeId === takeId);
    },
    async openModules() {
      return [...modules.values()].map((m) => ({ takeId: m.takeId, address: m.address }));
    },
  };
}
