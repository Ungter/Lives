// N1: the policy engine judges a take against its OWN owner's profile (the X-bound user), with the runtime user as the fallback.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDb } from "../db/testing.js";
import { createManualClock } from "../lib/clock.js";
import { getProfile, saveProfile } from "../memory/profile.js";
import { makeTakeId } from "../shared/ids.js";
import { PolicyContextSchema } from "../shared/schemas.js";
import { createPolicyEngine } from "./engine.js";
import { fakePrices, fixtureCatalog, testProfile } from "./fixtures.js";
import { createTakeOwnerProfile } from "./user-profile.js";

const db = await createTestDb();
afterAll(() => db?.drop());

describe.skipIf(!db)("policy resolves the take owner's profile (postgres)", () => {
  const devTake = makeTakeId("dev-take");
  const aliceTake = makeTakeId("alice-take");
  const noProfileTake = makeTakeId("bob-take");

  beforeAll(async () => {
    const pool = db!.pool;
    await saveProfile(pool, testProfile({ userId: "default" }));
    await saveProfile(pool, testProfile({ userId: "alice", bannedAssets: ["SAUCE"] }));
    await pool.query("INSERT INTO users (id) VALUES ('bob') ON CONFLICT DO NOTHING");
    for (const [id, user] of [[devTake, "default"], [aliceTake, "alice"], [noProfileTake, "bob"]] as const) {
      await pool.query("INSERT INTO takes (id, user_id, text, network, amount_usd, status) VALUES ($1, $2, 't', 'testnet', 10, 'draft')", [id, user]);
    }
  });

  const engine = (withResolver: boolean) => {
    const clock = createManualClock(1_800_000_000_000);
    return createPolicyEngine({
      network: "testnet",
      profile: () => getProfile(db!.pool, "default"),
      ...(withResolver ? { profileFor: createTakeOwnerProfile(db!.pool, "default") } : {}),
      prices: fakePrices(clock),
      catalog: fixtureCatalog("testnet"),
      clock,
    });
  };
  const ctx = (takeId?: string) => PolicyContextSchema.parse({ network: "testnet", phase: "execute", ...(takeId ? { takeId } : {}), assets: ["SAUCE"], usdValue: 5 });

  it("a take of another user is checked against that user's profile (their ban applies)", async () => {
    const e = engine(true);
    const alice = await e.evaluate("preTool", ctx(aliceTake));
    expect(alice.outcome).toBe("deny");
    expect(alice.reasons.map((r) => r.rule)).toContain("banned_asset");
    // the runtime user's own take, no take id and an unknown take use the single-user profile (SAUCE is not banned there)
    for (const c of [ctx(devTake), ctx(), ctx(makeTakeId("unknown"))]) {
      expect((await e.evaluate("preTool", c)).reasons.map((r) => r.rule)).not.toContain("banned_asset");
    }
  });

  it("without the resolver everything is judged by the runtime user's profile (the old behaviour)", async () => {
    expect((await engine(false).evaluate("preTool", ctx(aliceTake))).reasons.map((r) => r.rule)).not.toContain("banned_asset");
  });

  it("a bound user who never saved a profile gets the defaults, not the dev user's rules", async () => {
    const resolve = createTakeOwnerProfile(db!.pool, "default");
    expect(await resolve(ctx(noProfileTake))).toMatchObject({ userId: "bob" });
    expect(await resolve(ctx(devTake))).toBeUndefined();
  });
});