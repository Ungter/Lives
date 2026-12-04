import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { flashExecutorAbi } from "./abis.js";

describe("committed FlashExecutor ABI", () => {
  const functions = flashExecutorAbi.filter((item) => item.type === "function").map((item) => (item as { name: string }).name);

  it("exposes the strategy entry points, the callback and setup", () => {
    for (const name of ["leverageLoop", "deleverage", "collateralSwap", "liquidate", "executeOperation", "setup", "setVault", "setOperator", "sweep"]) {
      expect(functions).toContain(name);
    }
  });

  it("matches the Solidity struct field order the planner encodes", () => {
    const entry = (name: string) => flashExecutorAbi.find((i) => i.type === "function" && i.name === name) as unknown as { inputs: { components: { name: string }[] }[] };
    expect(entry("leverageLoop").inputs[0]!.components.map((c) => c.name)).toEqual(["collateral", "debt", "amount", "seed", "route", "minHealthFactor", "maxLeverageBps"]);
    expect(entry("deleverage").inputs[0]!.components.map((c) => c.name)).toEqual(["collateral", "debt", "amount", "collateralAmount", "route", "minHealthFactor"]);
    expect(entry("collateralSwap").inputs[0]!.components.map((c) => c.name)).toEqual(["oldCollateral", "newCollateral", "amount", "oldAmount", "route", "minHealthFactor"]);
    expect(entry("liquidate").inputs[0]!.components.map((c) => c.name)).toEqual(["collateral", "debt", "user", "debtToCover", "route", "minProfit"]);
  });

  it("is in sync with the Solidity source declarations", () => {
    const source = readFileSync(new URL("../../contracts/src/FlashExecutor.sol", import.meta.url), "utf8");
    for (const name of functions.filter((n) => !["ADDRESSES_PROVIDER", "LENDING_POOL", "ROUTER", "operator", "vault"].includes(n))) {
      expect(source).toMatch(new RegExp(`function ${name}\\(`));
    }
  });
});
