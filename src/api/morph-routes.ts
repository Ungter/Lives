// Morph routes: GET /takes/:id/morph and the morph's actions. Placeholder until the morph framework lands: { morph: null }.
import type { Context, Hono } from "hono";
import type { MorphService } from "../morphs/port.js";

export interface MorphRouteDeps {
  morphs?: MorphService;
  userOf(c: Context): Promise<string>;
  /** The :id of the request, after checking the caller owns the take. */
  takeIdOf(c: Context): Promise<string>;
}

export function registerMorphRoutes(app: Hono, deps: MorphRouteDeps): void {
  app.get("/takes/:id/morph", async (c) => {
    await deps.takeIdOf(c);
    return c.json({ morph: null });
  });
}
