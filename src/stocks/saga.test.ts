// Saga compensation of a failing stock leg (N2, PROPOSAL 6.4): the funding hop settled, the stock swap fails. The compensation of the settled
// step comes from the planner's stockCompensation (STOCK_FAILURE_MODE): "reroute" swaps the funds back to USDC (take rejected, nothing held),
// "cash" keeps them as cash (take `partial`). Either way a LEG_EXECUTED with status "partial" records the state. Mocked venue and sender only.
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { stockCompensation } from "../agent/planner/legs.js";
import { createTestDb } from "../db/testing.js";
import { createExecutor } from "../executor/index.js";
import { OPERATOR_ADDRESS, OPERATOR_ID, SAUCE_ID, TAKE_ID, USDC_ID, envFor, fakeAdapter, fakeMirror, fakeSender, fastClock, insertTake, mockHcs, ok, planOf, swapChanges, swapStep } from "../executor/testkit.js";
import { createPolicyEngine } from "../policy/index.js";
import { FIXTURE_ROUTER, fakePrices, fixtureCatalog, testProfile } from "../policy/fixtures.js";
import type { StockFailureMode } from "./constants.js";

const db = await createTestDb();
afterAll(() => db?.drop());
beforeEach(async () => {
  await db?.pool.query("TRUNCATE takes CASCADE");
  if (db) await insertTake(db.pool);
});

function build(mode: StockFailureMode) {
  const clock = fastClock();
  const sender = fakeSender();
  const hcs = mockHcs();
  const adapter = fakeAdapter("saucerswap_v1", "evm");
  const prices = fakePrices(clock);
  const catalog = fixtureCatalog("testnet");
  const engine = createPolicyEngine({ network: "testnet", profile: testProfile(), prices, catalog, clock, allowedContracts: [FIXTURE_ROUTER], allowedRecipients: [OPERATOR_ADDRESS] });
  const executor = createExecutor({ env: envFor(true), network: "testnet", db: db!.pool, venues: [adapter], policy: engine, hcs, mirror: fakeMirror(), sender, clock, prices, catalog });
  // sender: the first swap settles, the second (the stock leg) reverts, anything after is the re-route swap back to USDC
  let n = 0;
  sender.onEvm = (_tx, i) => {
    n += 1;
    const id = `${OPERATOR_ID}@${1_800_000_000 + i}.000000001`;
    if (n === 2) return { txId: id, success: false, status: "CONTRACT_REVERT_EXECUTED", balanceChanges: [] };
    if (n === 1) return ok(id, swapChanges({ asset: USDC_ID, amount: "10000000" }, { asset: SAUCE_ID, amount: "200000000" }));
    return ok(id, swapChanges({ asset: SAUCE_ID, amount: "200000000" }, { asset: USDC_ID, amount: "9900000" }));
  };
  const plan = planOf([
    // the staged funding hop of a stock leg (what the planner builds when the funding asset is not USDC), compensated per STOCK_FAILURE_MODE
    swapStep({ id: "fund", compensation: stockCompensation(mode, "SAUCE") }),
    swapStep({ id: "stock", assetIn: "SAUCE", assetOut: "USDC", amountIn: "200000000", dependsOn: ["fund"], compensation: stockCompensation(mode, "USDC") }),
  ]);
  return { executor, sender, hcs, adapter, plan };
}

const takeStatus = async () => (await db!.pool.query<{ status: string }>("SELECT status FROM takes WHERE id = $1", [TAKE_ID])).rows[0]!.status;
const partialEvents = (hcs: ReturnType<typeof mockHcs>) => hcs.published.map((p) => p.envelope).filter((e) => e.type === "LEG_EXECUTED" && e.body.status === "partial");

describe.skipIf(!db)("stock leg failure after the funding hop settled", () => {
  it("reroute: the settled funds are swapped back to USDC and the failure is recorded as a partial LEG_EXECUTED", async () => {
    const t = build("reroute");
    const report = await t.executor.executePlan(TAKE_ID, t.plan);
    expect(report.steps.map((s) => s.status)).toEqual(["compensated", "failed"]);
    expect(t.sender.evm).toHaveLength(3);
    expect(t.adapter.quotes.at(-1)).toMatchObject({ assetOut: "USDC" });
    expect(report.status).toBe("rejected");
    expect(await takeStatus()).toBe("rejected");
    const partial = partialEvents(t.hcs);
    expect(partial).toHaveLength(1);
    expect(partial[0]?.body).toMatchObject({ status: "partial", failedStep: "stock", compensated: ["fund"], keptAsCash: [] });
  });

  it("cash: the settled funds stay in the vault as cash and the take is partial", async () => {
    const t = build("cash");
    const report = await t.executor.executePlan(TAKE_ID, t.plan);
    expect(report.steps.map((s) => s.status)).toEqual(["settled", "failed"]);
    expect(t.sender.evm).toHaveLength(2); // no re-route swap
    expect(report.status).toBe("partial");
    expect(await takeStatus()).toBe("partial");
    expect(partialEvents(t.hcs)[0]?.body).toMatchObject({ status: "partial", failedStep: "stock", keptAsCash: ["fund"], compensated: [] });
  });
});
