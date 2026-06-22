import { describe, it, expect } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import type { Desk, Seed } from "../src/desk";
import { runEdition, fetchUrlText, type ToolRunner, type Edition } from "../src/almanac";
import seeds from "../src/seeds.generated.json";

describe("fetch_url guard", () => {
  it("rejects non-https, blocked hosts, and invalid URLs without fetching", async () => {
    expect(await fetchUrlText("http://example.com/x")).toMatch(/only https/i);
    expect(await fetchUrlText("https://localhost/x")).toMatch(/host not allowed/i);
    expect(await fetchUrlText("https://169.254.169.254/latest/meta-data")).toMatch(/host not allowed/i);
    expect(await fetchUrlText("https://10.0.0.5/x")).toMatch(/host not allowed/i);
    expect(await fetchUrlText("not a url")).toMatch(/invalid URL/i);
  });
});

// Narrow the generated untyped namespace to our class (same pattern as desk.test).
const deskNs = env.Desk as unknown as DurableObjectNamespace<Desk>;

// The real bundled seed, so a uniquely-named test instance (one per case, to keep
// durable memory isolated) still has The Almanac's identity + location.
const almanacSeed = (seeds as Record<string, Seed>)["the-almanac"];

// A unique instance per test so durable memory from one case never leaks into
// another (the DO is keyed by name). Each instance is pointed at the real seed.
async function freshDesk(suffix: string) {
  const name = `the-almanac-${suffix}-${crypto.randomUUID()}`;
  // Warm the instance through the SDK so onStart creates the memory tables.
  await getAgentByName(deskNs, name);
  return deskNs.get(deskNs.idFromName(name));
}

/** Point an instance's `seed()` at the bundled Almanac seed (its DO name differs). */
function useAlmanacSeed(desk: Desk): void {
  desk.seed = () => almanacSeed;
}

/** A fake runner that calls `file_edition` with the given payload, exactly once. */
function fileWith(edition: Edition): ToolRunner {
  return async ({ tools }) => {
    const file = tools.find((t) => t.name === "file_edition");
    if (!file) throw new Error("no file_edition tool");
    return file.function(edition as unknown as Record<string, unknown>);
  };
}

/** A fake runner that never files — a slow day. */
const standDown: ToolRunner = async () => "nothing fresh today";

const sample: Edition = {
  title: "A Cool, Clear Friday",
  summary: "Layer up; clear skies and a frost note from 1959.",
  body: "Good morning.\n\n**Sources**\n- [Open-Meteo](https://open-meteo.com/)\n",
  on_this_day: "Some Fresh Historic Event",
  quote: "Onward.",
  slug: "cool-clear-friday",
  tags: ["weather"],
};

describe("runEdition", () => {
  it("files: publishes the post + snapshot and records the covered fact", async () => {
    const stub = await freshDesk("file");
    const published: Array<{ path: string; md: string; message: string }> = [];

    const result = await runInDurableObject(stub, async (desk: Desk) => {
      useAlmanacSeed(desk);
      // Capture publishes instead of hitting GitHub.
      desk.publish = async (path, md, message) => {
        published.push({ path, md, message });
      };
      const edition = await runEdition(desk, fileWith(sample));
      const covered = await desk.hasCovered(sample.on_this_day);
      return { edition, covered };
    });

    expect(result.edition?.title).toBe(sample.title);
    expect(result.covered).toBe(true);

    // Both the post and the memory snapshot were published.
    const post = published.find((p) => p.path.includes("/posts/"));
    const snap = published.find((p) => p.path.endsWith("memories.yaml"));
    expect(post).toBeTruthy();
    expect(snap).toBeTruthy();
    // The post markdown carries house-rules frontmatter + the desk tag + body.
    expect(post!.md).toContain('title: "A Cool, Clear Friday"');
    expect(post!.md).toMatch(/tags: \["the-almanac", "weather"\]/);
    expect(post!.md).toContain("**Sources**");
    expect(snap!.md).toContain(sample.on_this_day);
  });

  it("slow day: never files → nothing published, nothing recorded", async () => {
    const stub = await freshDesk("slow");
    const published: unknown[] = [];

    const result = await runInDurableObject(stub, async (desk: Desk) => {
      useAlmanacSeed(desk);
      desk.publish = async (...args) => {
        published.push(args);
      };
      const edition = await runEdition(desk, standDown);
      const recent = await desk.recentCovered(20);
      return { edition, recent };
    });

    expect(result.edition).toBeNull();
    expect(result.recent).toHaveLength(0);
    expect(published).toHaveLength(0);
  });

  it("tick reports filed:false on a slow day and updates state", async () => {
    const stub = await freshDesk("tick-slow");
    const filed = await runInDurableObject(stub, async (desk: Desk) => {
      useAlmanacSeed(desk);
      desk.publish = async () => {};
      return desk.tick(standDown);
    });
    expect(filed.filed).toBe(false);
  });

  it("duplicate guard: re-filing a covered fact is REJECTED, not recorded twice", async () => {
    const stub = await freshDesk("dupe");
    const dupeFact = "Already Covered Yesterday";

    const out = await runInDurableObject(stub, async (desk: Desk) => {
      useAlmanacSeed(desk);
      desk.publish = async () => {};

      // Pre-seed the fact as already covered.
      await desk.recordCovered({
        date: "2026-06-21",
        slug: "old",
        on_this_day: dupeFact,
        quote: "Q",
      });
      const before = await desk.recentCovered(50);

      // Capture what the file_edition tool returns to the model.
      let toolReply = "";
      const runner: ToolRunner = async ({ tools }) => {
        const file = tools.find((t) => t.name === "file_edition")!;
        toolReply = await file.function({
          ...sample,
          on_this_day: dupeFact,
        } as unknown as Record<string, unknown>);
        return toolReply;
      };

      const edition = await runEdition(desk, runner);
      const after = await desk.recentCovered(50);
      return { toolReply, edition, beforeLen: before.length, afterLen: after.length };
    });

    expect(out.toolReply).toMatch(/REJECTED/i);
    expect(out.edition).toBeNull();
    // No duplicate row added (count unchanged).
    expect(out.afterLen).toBe(out.beforeLen);
  });
});
