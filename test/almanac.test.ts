import { describe, it, expect } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import type { Desk, Seed } from "../src/desk";
import {
  runEdition,
  fetchUrlText,
  type ReporterRun,
  type EditorRun,
} from "../src/almanac";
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

// A URL we can pretend the reporter "fetched" — fetchUrlText would normally hit
// the network, but the fake reporter runner below drives the real fetch_url tool
// against a stubbed global fetch so the success-set is populated genuinely.
const REAL_SOURCE = "https://en.wikipedia.org/wiki/June_22";

/**
 * A fake reporter that exercises the REAL fetch_url → submit_brief path: it first
 * calls fetch_url (populating the fetched-successfully set), then submit_brief
 * with that same url. `urlForBrief` lets a test cite an *unfetched* url to prove
 * the validation rejects it.
 */
function reportWith(opts: {
  fetchUrl: string; // url the reporter actually fetches
  urlForBrief: string; // url it claims in the brief (may differ → REJECTED)
  on_this_day?: string;
  captureReply?: (reply: string) => void;
}): ReporterRun {
  return async ({ tools }) => {
    const fetchTool = tools.find((t) => t.name === "fetch_url")!;
    const submit = tools.find((t) => t.name === "submit_brief")!;
    await fetchTool.function({ url: opts.fetchUrl });
    const reply = await submit.function({
      forecast: "high 71°F, low 63°F, 79% rain",
      on_this_day: opts.on_this_day ?? "A genuinely odd thing happened today",
      source_url: opts.urlForBrief,
    });
    opts.captureReply?.(reply);
    return reply;
  };
}

/** A fake reporter that never submits a brief — a slow day / unreachable sources. */
const reporterStandsDown: ReporterRun = async () => "nothing solid today";

/** A fake editor returning a JSON draft string (optionally wrapped in prose/fences). */
function editWith(
  draft: { title: string; summary: string; body: string; slug: string },
  wrap: "raw" | "fenced" | "prose" = "raw",
): EditorRun {
  return async () => {
    const json = JSON.stringify(draft);
    if (wrap === "fenced") return "```json\n" + json + "\n```";
    if (wrap === "prose") return `Here is the edition:\n\n${json}\n\nHope that works!`;
    return json;
  };
}

/** A fake editor whose output can't be parsed into the expected JSON shape. */
const editorGibberish: EditorRun = async () => "Sorry, I cannot write that today.";

const draft = {
  title: "A Cool, Clear Friday",
  summary: "Layer up; clear skies and a frost note from 1959.",
  body: "Good morning.\n\n**Sources**\n- [Open-Meteo](https://open-meteo.com)\n- [June 22](https://en.wikipedia.org/wiki/June_22)\n",
  slug: "cool-clear-friday",
};

// Stub global fetch so the real fetch_url tool "succeeds" for REAL_SOURCE without
// hitting the network. Returns ok text for the allowed wikipedia host.
function withStubbedFetch<T>(fn: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  globalThis.fetch = (async () =>
    new Response("On this day in 1969, something odd happened.", { status: 200 })) as typeof fetch;
  return fn().finally(() => {
    globalThis.fetch = original;
  });
}

describe("runEdition (two-phase Reporter→Editor)", () => {
  it("happy path: reporter brief + editor draft → publishes, records, code-set tags", async () => {
    const stub = await freshDesk("happy");
    const published: Array<{ path: string; md: string; message: string }> = [];

    const result = await withStubbedFetch(() =>
      runInDurableObject(stub, async (desk: Desk) => {
        useAlmanacSeed(desk);
        desk.publish = async (path, md, message) => {
          published.push({ path, md, message });
        };
        const edition = await runEdition(
          desk,
          reportWith({ fetchUrl: REAL_SOURCE, urlForBrief: REAL_SOURCE }),
          editWith(draft),
        );
        const covered = await desk.hasCovered("A genuinely odd thing happened today");
        return { edition, covered };
      }),
    );

    expect(result.edition?.title).toBe(draft.title);
    expect(result.covered).toBe(true);

    const post = published.find((p) => p.path.includes("/posts/"));
    const snap = published.find((p) => p.path.endsWith("memories.yaml"));
    expect(post).toBeTruthy();
    expect(snap).toBeTruthy();
    // Frontmatter + Sources + tags set in CODE (the-almanac present, the-wire absent).
    expect(post!.md).toContain('title: "A Cool, Clear Friday"');
    expect(post!.md).toContain("**Sources**");
    expect(post!.md).toMatch(/tags: \[/);
    expect(post!.md).toContain('"the-almanac"');
    expect(post!.md).toContain('"weather"');
    expect(post!.md).toContain('"history"');
    expect(post!.md).not.toContain("the-wire");
  });

  it("editor wrapping: JSON inside markdown fences / prose still parses", async () => {
    for (const wrap of ["fenced", "prose"] as const) {
      const stub = await freshDesk(`wrap-${wrap}`);
      const edition = await withStubbedFetch(() =>
        runInDurableObject(stub, async (desk: Desk) => {
          useAlmanacSeed(desk);
          desk.publish = async () => {};
          return runEdition(
            desk,
            reportWith({ fetchUrl: REAL_SOURCE, urlForBrief: REAL_SOURCE }),
            editWith(draft, wrap),
          );
        }),
      );
      expect(edition?.title).toBe(draft.title);
    }
  });

  it("reporter stands down (no brief) → nothing recorded, filed:false", async () => {
    const stub = await freshDesk("standdown");
    const published: unknown[] = [];

    const result = await runInDurableObject(stub, async (desk: Desk) => {
      useAlmanacSeed(desk);
      desk.publish = async (...args) => {
        published.push(args);
      };
      const edition = await runEdition(desk, reporterStandsDown, editWith(draft));
      const recent = await desk.recentCovered(20);
      return { edition, recent };
    });

    expect(result.edition).toBeNull();
    expect(result.recent).toHaveLength(0);
    expect(published).toHaveLength(0);
  });

  it("submit_brief with an invented/unfetched url is REJECTED, no brief captured", async () => {
    const stub = await freshDesk("invented");
    const published: unknown[] = [];
    let reply = "";

    const result = await withStubbedFetch(() =>
      runInDurableObject(stub, async (desk: Desk) => {
        useAlmanacSeed(desk);
        desk.publish = async (...args) => {
          published.push(args);
        };
        // Fetches REAL_SOURCE but cites an invented example.com url.
        const edition = await runEdition(
          desk,
          reportWith({
            fetchUrl: REAL_SOURCE,
            urlForBrief: "https://example.com/made-up",
            captureReply: (r) => {
              reply = r;
            },
          }),
          editWith(draft),
        );
        const recent = await desk.recentCovered(20);
        return { edition, recent };
      }),
    );

    expect(reply).toMatch(/REJECTED/i);
    expect(result.edition).toBeNull();
    expect(result.recent).toHaveLength(0);
    expect(published).toHaveLength(0);
  });

  it("editor returns unparseable text → runEdition returns null gracefully", async () => {
    const stub = await freshDesk("badeditor");
    const published: unknown[] = [];

    const result = await withStubbedFetch(() =>
      runInDurableObject(stub, async (desk: Desk) => {
        useAlmanacSeed(desk);
        desk.publish = async (...args) => {
          published.push(args);
        };
        const edition = await runEdition(
          desk,
          reportWith({ fetchUrl: REAL_SOURCE, urlForBrief: REAL_SOURCE }),
          editorGibberish,
        );
        const recent = await desk.recentCovered(20);
        return { edition, recent };
      }),
    );

    expect(result.edition).toBeNull();
    // The reporter's brief never gets published/recorded if the editor fails.
    expect(result.recent).toHaveLength(0);
    expect(published).toHaveLength(0);
  });

  it("runEdition returns null when the reporter stands down", async () => {
    const stub = await freshDesk("tick-slow");
    const edition = await runInDurableObject(stub, async (desk: Desk) => {
      useAlmanacSeed(desk);
      desk.publish = async () => {};
      return runEdition(desk, reporterStandsDown, editWith(draft));
    });
    expect(edition).toBeNull();
  });
});
