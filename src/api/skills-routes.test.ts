import { describe, expect, it } from "vitest";
import { WRAP_STAKE_LP_MACRO, MacroError, type Macro, type RunMacroRequest, type SkillsApi } from "../skills/index.js";
import { createTestApi } from "./testing.js";

const ID = "macro_abcdef012345";
const macro: Macro = { id: ID, userId: "default", name: WRAP_STAKE_LP_MACRO.name, codehash: "sha256:abc", definition: WRAP_STAKE_LP_MACRO, approvals: [], createdAt: "2026-01-01T00:00:00.000Z" };

function fakeSkills() {
  const calls: { fn: string; args: unknown[] }[] = [];
  const skills: SkillsApi = {
    async list(userId) {
      calls.push({ fn: "list", args: [userId] });
      return [macro];
    },
    async get(_u, id) {
      return id === ID ? macro : undefined;
    },
    async save(userId, request) {
      calls.push({ fn: "save", args: [userId, request] });
      if ("definition" in request && (request.definition as { name?: string }).name === "bad") throw new MacroError("invalid_definition", "steps.0.action: not allowed");
      return macro;
    },
    async run(userId, id, request?: RunMacroRequest) {
      calls.push({ fn: "run", args: [userId, id, request] });
      if (id !== ID) throw new MacroError("not_found", `macro ${id} not found`);
      if (request?.params?.amount === "1") throw new MacroError("invalid_params", "amount: below the minimum 100000000");
      if (request?.params?.amount === "2") throw new MacroError("unavailable", "stader is not available on testnet");
      return {
        macroId: id,
        invocationId: "inv_1",
        takeId: `0x${"ab".repeat(32)}`,
        plan: { version: 1, takeId: `0x${"ab".repeat(32)}`, network: "testnet", notionalUsd: 1, steps: [] } as never,
        report: { takeId: `0x${"ab".repeat(32)}`, status: "armed", dryRun: true, hcs: [], steps: [{ stepId: "s", status: "simulated", dryRun: true }] },
      };
    },
  };
  return { skills, calls };
}

const post = (app: ReturnType<typeof createTestApi>["app"], path: string, body: unknown) =>
  app.request(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("skills routes", () => {
  it("GET /skills lists summaries; GET /skills/macros/:id returns the definition", async () => {
    const { skills } = fakeSkills();
    const t = createTestApi({ overrides: { skills } });
    const list = (await (await t.app.request("/skills")).json()) as { skills: { id: string; steps: unknown[] }[] };
    expect(list.skills).toHaveLength(1);
    expect(list.skills[0]).toMatchObject({ id: ID, steps: [{ key: "wrap", venue: "saucerswap_v2", action: "swap" }, expect.anything(), expect.anything()] });
    const one = (await (await t.app.request(`/skills/macros/${ID}`)).json()) as { macro: { definition: { steps: unknown[] } } };
    expect(one.macro.definition.steps).toHaveLength(3);
    expect((await t.app.request("/skills/macros/macro_000000000000")).status).toBe(404);
    expect((await t.app.request("/skills/macros/nope")).status).toBe(400);
  });

  it("POST /skills/macros saves from a definition or a take and maps validation errors to 400", async () => {
    const { skills, calls } = fakeSkills();
    const t = createTestApi({ overrides: { skills } });
    expect((await post(t.app, "/skills/macros", { definition: WRAP_STAKE_LP_MACRO })).status).toBe(201);
    expect((await post(t.app, "/skills/macros", { takeId: `0x${"cd".repeat(32)}`, name: "from take" })).status).toBe(201);
    const bad = await post(t.app, "/skills/macros", { definition: { name: "bad" } });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: { message: string } }).error.message).toMatch(/not allowed/);
    expect((await post(t.app, "/skills/macros", { name: "x" })).status).toBe(400);
    expect(calls.filter((c) => c.fn === "save")).toHaveLength(3);
  });

  it("POST /skills/macros/:id/run passes only the allowed fields and reports the executor's outcome", async () => {
    const { skills, calls } = fakeSkills();
    const t = createTestApi({ overrides: { skills } });
    const res = await post(t.app, `/skills/macros/${ID}/run`, { params: { amount: "1000000000" }, dry: true, invocationId: "inv_1" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { run: { status: string; dryRun: boolean; takeId: string } }).run).toMatchObject({ status: "armed", dryRun: true });
    expect(calls.find((c) => c.fn === "run")!.args).toEqual(["default", ID, { params: { amount: "1000000000" }, dry: true, invocationId: "inv_1" }]);
    expect((await post(t.app, `/skills/macros/${ID}/run`, { params: {}, venue: "stader" })).status).toBe(400);
    expect((await post(t.app, `/skills/macros/${ID}/run`, { params: { amount: "1" } })).status).toBe(400);
    expect((await post(t.app, `/skills/macros/${ID}/run`, { params: { amount: "2" } })).status).toBe(409);
    expect((await post(t.app, "/skills/macros/macro_000000000000/run", {})).status).toBe(404);
  });
});
