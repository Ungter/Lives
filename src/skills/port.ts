// Adapter from SkillsApi to the tools' MacroPort, bound to one acting user (the tools carry no user id).
import type { MacroPort } from "../tools/types.js";
import type { SkillsApi } from "./service.js";

export function createMacroPort(skills: SkillsApi, userId: string): MacroPort {
  return {
    async list() {
      return (await skills.list(userId)).map((m) => ({
        id: m.id,
        name: m.name,
        ...(m.description ? { description: m.description } : {}),
        parameters: m.definition.parameters.map((p) => ({ name: p.name, type: p.type, ...(p.description ? { description: p.description } : {}) })),
        steps: m.definition.steps.map((s) => `${s.venue}:${s.action}`),
      }));
    },
    async run(input) {
      // No notionalUsd from the model: step USD values come from the oracle only.
      const run = await skills.run(userId, input.macroId, {
        params: input.params,
        ...(input.takeId ? { takeId: input.takeId } : {}),
        ...(input.invocationId ? { invocationId: input.invocationId } : {}),
      });
      return { takeId: run.takeId, invocationId: run.invocationId, report: run.report };
    },
  };
}
