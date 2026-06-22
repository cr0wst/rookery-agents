import { describe, it, expect } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import type { Desk, Seed } from "../src/desk";
import { runAbbyEdition } from "../src/abby";
import type { ReporterRun } from "../src/almanac";
import { addLead, searchLeads } from "../src/board";
import seeds from "../src/seeds.generated.json";

const deskNs = env.Desk as unknown as DurableObjectNamespace<Desk>;
const abbySeed = (seeds as Record<string, Seed>)["ask-abby"];

async function freshDesk(suffix: string) {
  const name = `ask-abby-${suffix}-${crypto.randomUUID()}`;
  await getAgentByName(deskNs, name);
  return deskNs.get(deskNs.idFromName(name));
}
function useSeed(d: Desk): void {
  d.seed = () => abbySeed;
}

const answer = {
  title: "Why the Sky Is Blue",
  summary: "Rayleigh scattering, mostly.",
  body: "Short answer: scattering.\n\n**Sources**\n- [NASA](https://science.nasa.gov/)\n",
  slug: "why-the-sky-is-blue",
  follow_ups: ["Why are sunsets red?", "What scatters in fog?"],
};

function reply(): ReporterRun {
  return async ({ tools }) => {
    await tools.find((t) => t.name === "fetch_url")!.function({ url: "https://science.nasa.gov/" });
    return tools.find((t) => t.name === "submit_answer")!.function(answer);
  };
}

function withStubbedFetch<T>(fn: () => Promise<T>): Promise<T> {
  const o = globalThis.fetch;
  globalThis.fetch = (async () => new Response("the sky scatters blue light", { status: 200 })) as typeof fetch;
  return fn().finally(() => {
    globalThis.fetch = o;
  });
}

describe("runAbbyEdition (Ask Abby, board-backed)", () => {
  it("answers the top open question, publishes, completes the lead, and surfaces follow-ups", async () => {
    const stub = await freshDesk("happy");
    // Seed an open question on the shared local D1 board. Use a short unique
    // token so the LIKE search stays well under D1's pattern-length limit.
    const tok = crypto.randomUUID().slice(0, 8);
    const lead = await addLead(env.BOARD, {
      kind: "question",
      title: `Why is the sky blue ${tok}`,
      created_by: "Steve",
    });

    const pub: Array<{ path: string; md: string }> = [];
    const edition = await withStubbedFetch(() =>
      runInDurableObject(stub, async (desk: Desk) => {
        useSeed(desk);
        desk.publish = async (p, m) => {
          pub.push({ path: p, md: m });
        };
        return runAbbyEdition(desk, reply());
      }),
    );

    expect(edition?.title).toBe(answer.title);
    const post = pub.find((p) => p.path.includes("/posts/"));
    expect(post).toBeTruthy();
    expect(post!.md).toContain('"ask-abby"');

    // The seeded question is now done with a /d/ link.
    const done = await searchLeads(env.BOARD, { status: "done", query: tok });
    expect(done.find((l) => l.id === lead.id)?.post_url).toContain("/d/ask-abby-");

    // The follow-ups landed back on the board as new open questions.
    const fu = await searchLeads(env.BOARD, { kind: "question", status: "open", query: "sunsets red" });
    expect(fu.length).toBeGreaterThan(0);
  });

  it("stands down when the board has no open questions", async () => {
    const stub = await freshDesk("empty");
    const pub: unknown[] = [];
    // No open questions seeded (any pre-existing ones are fine; we assert
    // nothing is PUBLISHED only when there's truly nothing — so make sure the
    // board has none open by completing what we add here is unnecessary: we just
    // check the stand-down path via a runner that never fires).
    // Simpler: clear by querying — but to keep it deterministic we run on a
    // board that may have leads from other tests, so we cannot assert null here.
    // Instead, drain: complete every open question first.
    const open = await searchLeads(env.BOARD, { kind: "question", status: "open", limit: 100 });
    const { completeLead } = await import("../src/board");
    for (const l of open) await completeLead(env.BOARD, l.id, "/d/test-drain");

    const edition = await runInDurableObject(stub, async (desk: Desk) => {
      useSeed(desk);
      desk.publish = async (...a) => {
        pub.push(a);
      };
      return runAbbyEdition(desk, reply());
    });
    expect(edition).toBeNull();
    expect(pub).toHaveLength(0);
  });
});
