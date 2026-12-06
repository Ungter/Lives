// Morph routes: each take's live panel (src/morphs).
//   GET  /takes/:id/morph                      the morph with its bindings resolved against live data ({ morph: null } before a basket)
//   POST /takes/:id/morph/regenerate           rebuilds the layout
//   POST /takes/:id/morph/actions/:actionId    runs one of the morph's declared actions ({ value?, confirm?, requestId? })
// Ownership is checked by `takeIdOf`; actions only run when the morph declares them and go through the take service / executor.
import type { Context, Hono } from "hono";
import { z } from "zod";
import { isMorphPanel, type MorphActionHost, type MorphService } from "../morphs/port.js";
import { ActionIdSchema } from "../morphs/schema.js";
import { ApiError, invalid, notFound, zodDetails } from "./errors.js";

export interface MorphRouteDeps {
  morphs?: MorphService;
  userOf(c: Context): Promise<string>;
  /** The :id of the request, after checking the caller owns the take. */
  takeIdOf(c: Context): Promise<string>;
  /** The take service's exit, used by the morph's exit action. Without it the exit action answers 409. */
  exit?: MorphActionHost["exit"];
}

export const MorphActionBodySchema = z
  .object({
    value: z.number().finite().optional(),
    confirm: z.boolean().optional(),
    requestId: z.string().trim().min(8).max(120).regex(/^[A-Za-z0-9:_-]+$/).optional(),
  })
  .strict();

async function bodyOf(c: Context): Promise<z.infer<typeof MorphActionBodySchema>> {
  const text = await c.req.text();
  let raw: unknown = {};
  if (text.trim()) {
    try {
      raw = JSON.parse(text);
    } catch {
      throw invalid("request body must be valid JSON");
    }
  }
  const parsed = MorphActionBodySchema.safeParse(raw);
  if (!parsed.success) throw new ApiError("validation_error", "request validation failed", zodDetails(parsed.error));
  return parsed.data;
}

export function registerMorphRoutes(app: Hono, deps: MorphRouteDeps): void {
  const panel = isMorphPanel(deps.morphs) ? deps.morphs : undefined;

  app.get("/takes/:id/morph", async (c) => {
    const takeId = await deps.takeIdOf(c);
    if (!panel) return c.json({ morph: null });
    return c.json({ morph: await panel.get({ userId: await deps.userOf(c), takeId }) });
  });

  app.post("/takes/:id/morph/regenerate", async (c) => {
    const takeId = await deps.takeIdOf(c);
    if (!panel) throw notFound("morph service");
    return c.json({ morph: await panel.regenerate({ userId: await deps.userOf(c), takeId }) });
  });

  app.post("/takes/:id/morph/actions/:actionId", async (c) => {
    const takeId = await deps.takeIdOf(c);
    if (!panel) throw notFound("morph service");
    const actionId = ActionIdSchema.safeParse(c.req.param("actionId"));
    if (!actionId.success) throw invalid("invalid action id");
    const body = await bodyOf(c);
    const host: MorphActionHost = {
      exit: async (userId, id, reason) => {
        if (!deps.exit) throw new ApiError("conflict", "exit is not available here");
        return deps.exit(userId, id, reason);
      },
    };
    const out = await panel.act(
      {
        userId: await deps.userOf(c),
        takeId,
        actionId: actionId.data,
        ...(body.value !== undefined ? { value: body.value } : {}),
        ...(body.confirm !== undefined ? { confirm: body.confirm } : {}),
        ...(body.requestId ? { requestId: body.requestId } : {}),
      },
      host,
    );
    return c.json(out);
  });
}
