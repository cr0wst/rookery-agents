import { describe, it, expect } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import type { Desk, Seed } from "../src/desk";
import { runWireEdition } from "../src/wire";
import type { ReporterRun } from "../src/almanac";
import { SEEDS as seeds } from "../src/seeds";

const deskNs = env.Desk as unknown as DurableObjectNamespace<Desk>;
const wireSeed = (seeds as Record<string, Seed>)["the-wire"];

async function freshDesk(suffix: string) {
  const name = `the-wire-${suffix}-${crypto.randomUUID()}`;
  await getAgentByName(deskNs, name);
  return deskNs.get(deskNs.idFromName(name));
}
/** Point an instance's `seed()` at the bundled Wire seed (its DO name differs). */
function useWireSeed(desk: Desk): void {
  desk.seed = () => wireSeed;
}

const digest = {
  title: "A Quiet Morning on the Orange Site",
  summary: "Three threads worth your coffee: a compiler, a postmortem, and a debate.",
  body: "Good morning.\n\n**Sources**\n- [A](https://example.com/a) · [HN](https://news.ycombinator.com/item?id=1)\n",
  slug: "quiet-morning-orange-site",
  covered: ["A new compiler", "A juicy postmortem"],
};

/** A fake reporter that exercises fetch_top_stories then files the digest above. */
function reportDigest(): ReporterRun {
  return async ({ tools }) => {
    await tools.find((t) => t.name === "fetch_top_stories")!.function({});
    return tools.find((t) => t.name === "submit_digest")!.function(digest);
  };
}
/** A fake reporter that never files — a slow day. */
const reporterStandsDown: ReporterRun = async () => "slow day";

// Stub global fetch so fetch_top_stories "succeeds" without the network.
function withStubbedFetch<T>(fn: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("topstories.json")) return new Response(JSON.stringify([1, 2, 3]), { status: 200 });
    const m = url.match(/item\/(\d+)\.json/);
    if (m) {
      const id = Number(m[1]);
      return new Response(
        JSON.stringify({ id, title: `Story ${id}`, url: `https://example.com/${id}`, score: 100 + id, descendants: id, by: "alice" }),
        { status: 200 },
      );
    }
    return new Response("article body", { status: 200 });
  }) as typeof fetch;
  return fn().finally(() => {
    globalThis.fetch = original;
  });
}

describe("runWireEdition (single-model HN digest)", () => {
  it("happy path: digest → publishes, records covered, code-set the-wire tag", async () => {
    const stub = await freshDesk("happy");
    const published: Array<{ path: string; md: string }> = [];

    const result = await withStubbedFetch(() =>
      runInDurableObject(stub, async (desk: Desk) => {
        useWireSeed(desk);
        desk.publish = async (path, md) => {
          published.push({ path, md });
        };
        const edition = await runWireEdition(desk, reportDigest());
        const covered = await desk.hasCovered("A new compiler");
        return { edition, covered };
      }),
    );

    expect(result.edition?.title).toBe(digest.title);
    expect(result.covered).toBe(true);

    const post = published.find((p) => p.path.includes("/posts/"));
    expect(post).toBeTruthy();
    expect(post!.md).toContain('title: "A Quiet Morning on the Orange Site"');
    expect(post!.md).toContain('"the-wire"');
    expect(post!.md).toContain("**Sources**");
    expect(post!.md).not.toContain("the-almanac");
    expect(published.some((p) => p.path.endsWith("memories.yaml"))).toBe(true);
  });

  it("splices the blog context (when provided) into the reporter's system prompt", async () => {
    const stub = await freshDesk("blogctx");
    let captured = "";
    const captureSystem: ReporterRun = async ({ system, tools }) => {
      captured = system;
      return tools.find((t) => t.name === "submit_digest")!.function(digest);
    };

    await withStubbedFetch(() =>
      runInDurableObject(stub, async (desk: Desk) => {
        useWireSeed(desk);
        desk.publish = async () => {};
        // Override the read-the-blog seam (mirrors publish/seed overrides).
        desk.blogContext = async () => 'Weigh it: Steve > PCC > desks.\n\n"Editorial intent" — go.';
        await runWireEdition(desk, captureSystem);
      }),
    );

    expect(captured).toContain("What the Rookery's been saying lately (weigh it):");
    expect(captured).toContain('"Editorial intent" — go.');
  });

  it("injects nothing when the blog context is empty (fail-open)", async () => {
    const stub = await freshDesk("noblogctx");
    let captured = "";
    const captureSystem: ReporterRun = async ({ system, tools }) => {
      captured = system;
      return tools.find((t) => t.name === "submit_digest")!.function(digest);
    };

    await withStubbedFetch(() =>
      runInDurableObject(stub, async (desk: Desk) => {
        useWireSeed(desk);
        desk.publish = async () => {};
        desk.blogContext = async () => "";
        await runWireEdition(desk, captureSystem);
      }),
    );

    expect(captured).not.toContain("What the Rookery's been saying lately");
  });

  it("stands down (no digest) → null, nothing published", async () => {
    const stub = await freshDesk("standdown");
    const published: unknown[] = [];

    const result = await withStubbedFetch(() =>
      runInDurableObject(stub, async (desk: Desk) => {
        useWireSeed(desk);
        desk.publish = async (...a) => {
          published.push(a);
        };
        const edition = await runWireEdition(desk, reporterStandsDown);
        const recent = await desk.recentCovered(20);
        return { edition, recent };
      }),
    );

    expect(result.edition).toBeNull();
    expect(result.recent).toHaveLength(0);
    expect(published).toHaveLength(0);
  });
});
