export type Verdict = { ok: true } | { ok: false; message: string };
export function isInside(workdir: string, target: string): boolean;
export function relPath(workdir: string, target: string): string;
export function pathsOf(toolName: string, input: Record<string, unknown>): string[];
export function checkGenerateBash(command: unknown): Verdict;
export function checkAuditBash(command: unknown, workdir: string): Verdict;
export function decideTool(args: { toolName: string; input: Record<string, unknown>; workdir: string; mode: "generate" | "audit" }): Verdict;
export function toolsFor(mode: "generate" | "audit"): string[];
export function sandboxEnv(source: Record<string, string | undefined>, extra?: Record<string, string>): Record<string, string>;
