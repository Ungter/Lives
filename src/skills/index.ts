// Saved macro skills (N9, PROPOSAL 6.6): parameterized macros over venue actions, stored in `skills`, run through the executor. See docs/modules.md.
export {
  ALLOWED_STEPS,
  MacroDefinitionSchema,
  MacroError,
  isAllowedStep,
  parseDefinition,
  type Macro,
  type MacroDefinition,
  type MacroDefinitionInput,
  type MacroStep,
  type ParamSpec,
} from "./schema.js";
export { expandMacro, newInvocationId, resolveParams, type ExpandContext, type ResolvedParams, type StepQuoteRequest } from "./expand.js";
export { getMacro, listMacros, macroId, saveMacro, type SaveMacroInput, type SkillStoreDeps } from "./store.js";
export { macroFromTake, type FromTakeInput } from "./from-take.js";
export { WRAP_STAKE_LP_MACRO } from "./example.js";
export { createSkills, type MacroRun, type RunMacroRequest, type SaveMacroRequest, type SkillsApi, type SkillsDeps } from "./service.js";
export { createMacroPort } from "./port.js";
