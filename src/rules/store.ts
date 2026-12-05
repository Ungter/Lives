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
}

export interface RuleStore {
  /** Every kill condition of the take, oldest first. */
  conditions(takeId: string): Promise<StoredCondition[]>;
  /** Marks conditions as enforced on-chain by `moduleAddress`. */
  markOnchain(takeId: string, assignments: readonly { id: string; moduleAddress: string }[]): Promise<void>;
  /** The take's on-chain conditions went off: status triggered. */
  markTriggered(takeId: string): Promise<void>;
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

    async upsertModule(row) {
      await db.query(
        `INSERT INTO rule_modules (address, take_id, codehash, template_id, test_report_uri, halmos_report_uri, halmos_hash)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (address) DO UPDATE
            SET take_id = EXCLUDED.take_id, codehash = EXCLUDED.codehash, template_id = EXCLUDED.template_id,
                test_report_uri = EXCLUDED.test_report_uri, halmos_report_uri = EXCLUDED.halmos_report_uri, halmos_hash = EXCLUDED.halmos_hash`,
        [row.address.toLowerCase(), row.takeId, row.codehash, row.templateId, row.testReportUri ?? null, row.halmosReportUri ?? null, row.halmosHash ?? null],
      );
    },

    async moduleOf(takeId) {
      const { rows } = await db.query<{ address: string; take_id: string; codehash: string; template_id: string | null; test_report_uri: string | null; halmos_report_uri: string | null; halmos_hash: string | null }>(
        "SELECT address, take_id, codehash, template_id, test_report_uri, halmos_report_uri, halmos_hash FROM rule_modules WHERE take_id = $1 ORDER BY created_at DESC LIMIT 1",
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
      };
    },

    async openModules() {
      const { rows } = await db.query<{ take_id: string; address: string }>(
        `SELECT rm.take_id, rm.address FROM rule_modules rm JOIN takes t ON t.id = rm.take_id WHERE t.status IN ('open', 'partial') ORDER BY rm.created_at`,
      );
      return rows.map((r) => ({ takeId: r.take_id, address: r.address }));
    },
  };
}

export interface MemoryRuleStore extends RuleStore {
  modules: Map<string, RuleModuleRow>;
}

export function createMemoryRuleStore(seed: Record<string, readonly KillCondition[]> = {}): MemoryRuleStore {
  const rows = new Map<string, StoredCondition[]>();
  let next = 1;
  for (const [takeId, conditions] of Object.entries(seed)) {
    rows.set(takeId, conditions.map((condition) => ({ id: String(next++), condition, status: "active", enforcement: "offchain" })));
  }
  const modules = new Map<string, RuleModuleRow>();
  return {
    modules,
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
    async upsertModule(row) {
      modules.set(row.address.toLowerCase(), { ...row, address: row.address.toLowerCase() });
    },
    async moduleOf(takeId) {
      return [...modules.values()].reverse().find((m) => m.takeId === takeId);
    },
    async openModules() {
      return [...modules.values()].map((m) => ({ takeId: m.takeId, address: m.address }));
    },
  };
}
