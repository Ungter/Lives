import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

type Verdict = { verdict: string; test: string };
type Variant = { contract: string; expect: "pass" | "fail"; defect: string };
interface StrengthCheck {
  VARIANTS: Variant[];
  parseHalmos(output: string): Verdict[];
  judge(variant: Variant, results: Verdict[], exitCode: number): { ok: boolean; message: string };
}

const here = dirname(fileURLToPath(import.meta.url));
const mod = (await import(pathToFileURL(join(here, "strength-check.mjs")).href)) as StrengthCheck;

describe("strength-check runner", () => {
  it("parses halmos output with colours and carriage-return progress lines", () => {
    const output = [
      "Running 3 tests for test/x.t.sol:HalmosBrokenX",
      "\u001b[31mCounterexample: \r\n    p_a = 0x00\u001b[0m\r\n\u001b[31m[FAIL]\u001b[0m checkBroken_a(uint256,bool) (paths: 4, time: 0.2s, bounds: [])",
      "progress\r[PASS] checkBroken_b(uint256) (paths: 1)",
      "[TIMEOUT] checkBroken_c(uint256) (paths: 1)",
      "Symbolic test result: 1 passed; 1 failed; time: 1s",
    ].join("\n");
    expect(mod.parseHalmos(output)).toEqual([
      { verdict: "FAIL", test: "checkBroken_a" },
      { verdict: "PASS", test: "checkBroken_b" },
      { verdict: "TIMEOUT", test: "checkBroken_c" },
    ]);
  });

  it("a broken module must produce a counterexample; passing everything is a verdict failure", () => {
    const broken = mod.VARIANTS.find((v) => v.expect === "fail")!;
    expect(mod.judge(broken, [{ verdict: "PASS", test: "p" }, { verdict: "FAIL", test: "q" }], 1)).toMatchObject({ ok: true });
    expect(mod.judge(broken, [{ verdict: "PASS", test: "p" }], 0)).toMatchObject({ ok: false });
    // a timeout is not a catch
    expect(mod.judge(broken, [{ verdict: "TIMEOUT", test: "p" }], 1)).toMatchObject({ ok: false });
    expect(mod.judge(broken, [], 1)).toMatchObject({ ok: false });
  });

  it("the control must pass everything and nothing may be inconclusive", () => {
    const control = mod.VARIANTS.find((v) => v.expect === "pass")!;
    expect(mod.judge(control, [{ verdict: "PASS", test: "p" }], 0)).toMatchObject({ ok: true });
    expect(mod.judge(control, [{ verdict: "PASS", test: "p" }, { verdict: "FAIL", test: "q" }], 1)).toMatchObject({ ok: false });
    expect(mod.judge(control, [{ verdict: "PASS", test: "p" }, { verdict: "ERROR", test: "q" }], 0)).toMatchObject({ ok: false });
    expect(mod.judge(control, [], 0)).toMatchObject({ ok: false });
  });

  it("lists exactly the broken-module test contracts that exist in contracts/test/halmos/broken", () => {
    const source = readFileSync(join(here, "..", "..", "contracts", "test", "halmos", "broken", "BrokenRules.halmos.t.sol"), "utf8");
    const declared = [...source.matchAll(/^contract (Halmos\w+) is RuleBrokenChecks/gm)].map((m) => m[1]).sort();
    expect(mod.VARIANTS.map((v) => v.contract).sort()).toEqual(declared);
    expect(mod.VARIANTS.filter((v) => v.expect === "fail").length).toBeGreaterThanOrEqual(4);
  });
});
