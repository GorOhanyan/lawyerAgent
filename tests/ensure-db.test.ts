import { describe, expect, it, vi } from "vitest";
import { ensureDb, localTarget } from "../scripts/ensure-db";

const base = { lockFile: `/tmp/ensure-db-test-${process.pid}.lock`, logFile: "/tmp/x.log", sleep: async () => {}, waitMs: 2000, args: () => ["--port=5433"] };

describe("ensureDb", () => {
  it("ignores non-local urls", () => {
    expect(localTarget("pglite://./data/pglite")).toBeNull();
    expect(localTarget("postgres://u:p@db.example.com:5433/x")).toBeNull();
    expect(localTarget("postgres://u:p@localhost:5432/x")).toBeNull();
    expect(localTarget("postgres://u:p@127.0.0.1:5433/x")).toEqual({ host: "127.0.0.1", port: 5433 });
  });
  it("does nothing when the port is live", async () => {
    const spawnServer = vi.fn();
    expect(await ensureDb("postgres://a:b@127.0.0.1:5433/postgres", { ...base, isOpen: async () => true, spawnServer })).toBe("running");
    expect(spawnServer).not.toHaveBeenCalled();
  });
  it("spawns once when the port is dead and waits for it", async () => {
    let up = false;
    const spawnServer = vi.fn(() => void (up = true));
    const r = await ensureDb("postgres://a:b@localhost:5433/postgres", { ...base, isOpen: async () => up, spawnServer });
    expect(r).toBe("started");
    expect(spawnServer).toHaveBeenCalledTimes(1);
  });
});
