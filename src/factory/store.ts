// Persistence of the factory: the job log (`factory_jobs`, migration 011) and the rule templates saved as skills (`skills`, kind
// 'rule_template'). Rule module rows and kill-condition enforcement go through the rules store (src/rules/store.ts). The memory
// implementation backs tests and offline CLI runs.
import type { Db } from "../db/client.js";
import { hashJson } from "../lib/hash.js";
import type { FactoryJobResult } from "./types.js";

export interface RuleTemplateSkill {
  id: string;
  /** keccak256 of the runtime code of a module of this template (what the vault owner approves). */
  codehash: string;
  definition: Record<string, unknown>;
}

export interface FactoryStore {
  recordJob(result: FactoryJobResult): Promise<void>;
  /** Saves the template of a shipped rule as a skill (idempotent: the same template is one row). */
  saveTemplate(skill: RuleTemplateSkill): Promise<void>;
}

/** `rule_template_<12 hex>`: the same code hash and shape is one skill. */
export const templateSkillId = (codehash: string, shape: unknown): string => `rule_template_${hashJson({ codehash, shape }).slice("sha256:".length, "sha256:".length + 12)}`;

const jobRow = (r: FactoryJobResult) => ({
  steps: JSON.stringify(r.steps),
  reports: JSON.stringify(r.reports),
});

export function createPgFactoryStore(db: Db): FactoryStore {
  return {
    async recordJob(result) {
      const { steps, reports } = jobRow(result);
      await db.query(
        `INSERT INTO factory_jobs (id, take_id, path, variant, outcome, reason, dry_run, iterations, steps, reports)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb)
         ON CONFLICT (id) DO UPDATE SET outcome = EXCLUDED.outcome, reason = EXCLUDED.reason, dry_run = EXCLUDED.dry_run,
           iterations = EXCLUDED.iterations, steps = EXCLUDED.steps, reports = EXCLUDED.reports`,
        [result.jobId, result.takeId, result.path, result.variant, result.outcome, result.reason ?? null, result.dryRun, result.iterations, steps, reports],
      );
    },
    async saveTemplate(skill) {
      await db.query(`INSERT INTO skills (id, kind, codehash, definition) VALUES ($1, 'rule_template', $2, $3::jsonb) ON CONFLICT (id) DO NOTHING`, [skill.id, skill.codehash, JSON.stringify(skill.definition)]);
    },
  };
}

export interface MemoryFactoryStore extends FactoryStore {
  jobs: Map<string, FactoryJobResult>;
  templates: Map<string, RuleTemplateSkill>;
}

export function createMemoryFactoryStore(): MemoryFactoryStore {
  const jobs = new Map<string, FactoryJobResult>();
  const templates = new Map<string, RuleTemplateSkill>();
  return {
    jobs,
    templates,
    async recordJob(result) {
      // a copy (the rule's nodes carry bigint levels)
      jobs.set(result.jobId, JSON.parse(JSON.stringify(result, (_k, v: unknown) => (typeof v === "bigint" ? v.toString() : v))) as FactoryJobResult);
    },
    async saveTemplate(skill) {
      if (!templates.has(skill.id)) templates.set(skill.id, skill);
    },
  };
}
