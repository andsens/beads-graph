import { describe, expect, it } from "vitest";
import { pluginNotUpYet, waitForPlugin } from "../client/wait-for-plugin";

/** A clock that only moves when the wait sleeps. */
function fakeClock() {
  let time = 0;
  return {
    now: () => time,
    sleep: async (ms: number) => {
      time += ms;
    },
  };
}

describe("pluginNotUpYet", () => {
  it("knows the errors of a plugin server that is still starting", () => {
    expect(pluginNotUpYet(new Error("Plugin is not available: beads-graph"))).toBe(true);
    expect(pluginNotUpYet(new Error("Plugin service is unavailable"))).toBe(true);
    expect(pluginNotUpYet(new Error("Plugin beads-graph did not initialize"))).toBe(true);
    expect(pluginNotUpYet(new Error("Transport not connected (status: connecting)"))).toBe(true);
  });
  it("takes failures of the core as real", () => {
    expect(pluginNotUpYet(new Error("beads-graph serve: spawn beads-graph ENOENT"))).toBe(false);
    expect(pluginNotUpYet(new Error("beads-graph serve: exited (1) before it was listening: no .beads"))).toBe(false);
    expect(pluginNotUpYet(new Error('beads-graph serve: no "listening" line within 20000 ms'))).toBe(false);
    expect(pluginNotUpYet(new Error("beads-graph settings: invalid"))).toBe(false);
  });
});

describe("waitForPlugin", () => {
  it("waits while the plugin server is not up, then answers", async () => {
    const clock = fakeClock();
    let calls = 0;
    const url = await waitForPlugin(
      async () => {
        calls += 1;
        if (calls < 4) throw new Error("Plugin is not available: beads-graph");
        return "http://127.0.0.1:4000/";
      },
      { ...clock, retryMs: 500, timeoutMs: 10_000 },
    );
    expect(url).toBe("http://127.0.0.1:4000/");
    expect(calls).toBe(4);
    expect(clock.now()).toBe(1_500);
  });

  it("shows a real failure at once", async () => {
    const clock = fakeClock();
    let calls = 0;
    await expect(
      waitForPlugin(
        async () => {
          calls += 1;
          throw new Error("beads-graph serve: spawn beads-graph ENOENT");
        },
        { ...clock },
      ),
    ).rejects.toThrow("spawn beads-graph ENOENT");
    expect(calls).toBe(1);
    expect(clock.now()).toBe(0);
  });

  it("gives up after the timeout with the reason", async () => {
    const clock = fakeClock();
    await expect(
      waitForPlugin(
        async () => {
          throw new Error("Plugin is not available: beads-graph");
        },
        { ...clock, retryMs: 500, timeoutMs: 5_000 },
      ),
    ).rejects.toThrow("The beads-graph plugin did not start within 5 s: Plugin is not available: beads-graph");
    expect(clock.now()).toBe(5_000);
  });

  it("waits through a real timer", async () => {
    let calls = 0;
    const started = Date.now();
    const url = await waitForPlugin(
      async () => {
        calls += 1;
        if (Date.now() - started < 60) throw new Error("Plugin is not available: beads-graph");
        return "ok";
      },
      { retryMs: 20, timeoutMs: 2_000 },
    );
    expect(url).toBe("ok");
    expect(calls).toBeGreaterThan(1);
  });
});
