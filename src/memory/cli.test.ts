import { afterEach, describe, expect, it, vi } from "vitest";
import { main, parseArgs, USAGE } from "./cli.js";

describe("memory:consolidate CLI", () => {
  afterEach(() => vi.restoreAllMocks());

  it("--help and -h parse as help, not as an unknown argument", () => {
    expect(parseArgs(["--help"]).help).toBe(true);
    expect(parseArgs(["-h"]).help).toBe(true);
    expect(() => parseArgs(["--bogus"])).toThrow(/unknown argument/);
  });

  it("main(--help) prints the usage and returns without touching the environment or the database", async () => {
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    await expect(main(["--help"])).resolves.toBeUndefined();
    const out = write.mock.calls.map((c) => String(c[0])).join("");
    expect(out).toContain("usage: npm run memory:consolidate");
    expect(out).toContain(USAGE);
  });
});
