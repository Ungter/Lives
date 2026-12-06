import { afterEach, describe, expect, it, vi } from "vitest";
import { main, USAGE } from "./cli.js";

describe("leaderboard CLI", () => {
  afterEach(() => vi.restoreAllMocks());

  it("--help and -h print the usage and return without touching the environment or the database", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await expect(main(["--help"])).resolves.toBeUndefined();
    await expect(main(["-h"])).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledTimes(2);
    expect(String(log.mock.calls[0]![0])).toBe(USAGE);
    expect(USAGE).toContain("usage: npm run leaderboard");
  });
});
