// Macro skill endpoints (N9, backend only):
//   GET  /skills                        the user's saved macros (summaries)
//   GET  /skills/macros/:id             one macro with its full definition
//   POST /skills/macros                 { definition } or { takeId, name, description?, includeSimulated? } -> saves (SKILL_SAVED on the agent topic)
//   POST /skills/macros/:id/run         { params?, takeId?, notionalUsd?, dry?, invocationId? } -> runs through the executor: every step is
//                                       policy-gated; a dry-run unless LIVE_TX=1 (dry:true forces a simulation even then)
import type { Context, Hono } from "hono";
import { z, type ZodType, type ZodTypeDef } from "zod";
import { TakeIdSchema } from "../shared/schemas.js";
import { MacroError, type Macro } from "../skills/schema.js";
import type { SkillsApi } from "../skills/service.js";
import { ApiError, invalid, notFound, zodDetails } from "./errors.js";

const SaveBodySchema = z.union([
  z.object({ definition: z.unknown().refine((v) => v !== undefined, "definition is required") }).strict(),
  z.object({ takeId: TakeIdSchema, name: z.string().min(1).max(80), description: z.string().max(400).optional(), includeSimulated: z.boolean().optional() }).strict(),
]);
const RunBodySchema = z
  .object({
    params: z.record(z.union([z.string().max(80), z.number()])).optional(),
    takeId: TakeIdSchema.optional(),
    notionalUsd: z.number().positive().max(10_000_000).optional(),
    dry: z.boolean().optional(),
    invocationId: z.string().regex(/^[A-Za-z0-9_-]{4,40}$/).optional(),
  })
  .strict();

async function body<T>(c: Context, schema: ZodType<T, ZodTypeDef, unknown>): Promise<T> {
  const text = await c.req.text();
  let raw: unknown = {};
  if (text.trim().length > 0) {
    try {
      raw = JSON.parse(text);
    } catch {
      throw invalid("request body must be valid JSON");
    }
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new ApiError("validation_error", "request validation failed", zodDetails(parsed.error));
  return parsed.data;
}

function translate(err: unknown): never {
  if (err instanceof MacroError) {
    if (err.code === "not_found") throw new ApiError("not_found", err.message);
    if (err.code === "tampered" || err.code === "unavailable") throw new ApiError("conflict", err.message);
    throw new ApiError("validation_error", err.message);
  }
  throw err;
}

export const summarizeMacro = (m: Macro) => ({
  id: m.id,
  name: m.name,
  ...(m.description ? { description: m.description } : {}),
  codehash: m.codehash,
  parameters: m.definition.parameters,
  steps: m.definition.steps.map((s) => ({ key: s.key, venue: s.venue, action: s.action })),
  ...(m.sourceTakeId ? { sourceTakeId: m.sourceTakeId } : {}),
  createdAt: m.createdAt,
  hcsSeq: m.hcsSeq ?? null,
});

export interface SkillsRouteDeps {
  skills: SkillsApi;
  userOf: (c: Context) => Promise<string>;
}

export function registerSkillsRoutes(app: Hono, deps: SkillsRouteDeps): void {
  const idOf = (c: Context): string => {
    const id = c.req.param("id") ?? "";
    if (!/^macro_[0-9a-f]{12}$/.test(id)) throw invalid("invalid macro id");
    return id;
  };

  app.get("/skills", async (c) => c.json({ skills: (await deps.skills.list(await deps.userOf(c))).map(summarizeMacro) }));

  app.get("/skills/macros/:id", async (c) => {
    const macro = await deps.skills.get(await deps.userOf(c), idOf(c)).catch(translate);
    if (!macro) throw notFound("macro", c.req.param("id"));
    return c.json({ macro: { ...summarizeMacro(macro), definition: macro.definition } });
  });

  app.post("/skills/macros", async (c) => {
    const request = await body(c, SaveBodySchema);
    try {
      const macro = await deps.skills.save(await deps.userOf(c), request);
      return c.json({ macro: { ...summarizeMacro(macro), definition: macro.definition } }, 201);
    } catch (err) {
      return translate(err);
    }
  });

  app.post("/skills/macros/:id/run", async (c) => {
    const request = await body(c, RunBodySchema);
    const userId = await deps.userOf(c);
    const id = idOf(c);
    try {
      const run = await deps.skills.run(userId, id, request);
      return c.json({ run: { macroId: run.macroId, invocationId: run.invocationId, takeId: run.takeId, status: run.report.status, dryRun: run.report.dryRun, steps: run.report.steps, plan: run.plan } });
    } catch (err) {
      return translate(err);
    }
  });
}
