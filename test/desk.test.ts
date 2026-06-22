import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import { getAgentByName } from "agents";
import type { Desk } from "../src/desk";

// The generated `Env.Desk` is an untyped DurableObjectNamespace; narrow it to
// our class so the agent stub exposes Desk's RPC methods.
const deskNs = env.Desk as unknown as DurableObjectNamespace<Desk>;

describe("Desk", () => {
  it("seeds identity from the bundled seed", async () => {
    const desk = await getAgentByName(deskNs, "the-almanac");
    const id = await desk.getIdentity();
    // config.name is the persona; the desk label lives in config.desk.
    expect(id.name).toBe("Dewey Skylark");
    expect(id.beat).toContain("Sky and calendar");
    expect(id.location?.city).toContain("Westerville");
  });

  it("persists memory across separate getAgentByName calls", async () => {
    const a = await getAgentByName(deskNs, "the-almanac");
    expect(await a.hasCovered("Test Event")).toBe(false);

    await a.recordCovered({
      date: "2026-06-23",
      slug: "x",
      on_this_day: "Test Event",
      quote: "Q",
    });

    // Re-fetch a fresh handle to the SAME named agent. The covered row must
    // still be there — proving durable SQLite memory survives across calls.
    const again = await getAgentByName(deskNs, "the-almanac");
    expect(await again.hasCovered("Test Event")).toBe(true);
  });
});
