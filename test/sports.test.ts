import { describe, it, expect } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import type { Desk, Seed } from "../src/desk";
import { runSportsEdition } from "../src/sports";
import type { ReporterRun } from "../src/almanac";
import seeds from "../src/seeds.generated.json";

const deskNs = env.Desk as unknown as DurableObjectNamespace<Desk>;
const sportsSeed = (seeds as Record<string, Seed>)["the-press-box"];

async function freshDesk(suffix: string) {
  const name = `the-press-box-${suffix}-${crypto.randomUUID()}`;
  await getAgentByName(deskNs, name);
  return deskNs.get(deskNs.idFromName(name));
}
function useSeed(d: Desk): void {
  d.seed = () => sportsSeed;
}

const story = {
  title: "Crew Edge Atlanta",
  summary: "A 2-0 home win to open the week.",
  body: "Good evening.\n\n| Match | Score |\n|---|---|\n| CLB v ATL | 2-0 |\n\n**Sources**\n- [ESPN](https://www.espn.com/)\n",
  slug: "crew-edge-atlanta",
  covered: ["Crew 2-0 ATL 2026-05-24"],
};

function report(): ReporterRun {
  return async ({ tools }) => {
    await tools.find((t) => t.name === "fetch_crew")!.function({});
    await tools.find((t) => t.name === "fetch_aviators")!.function({});
    return tools.find((t) => t.name === "submit_story")!.function(story);
  };
}
const standDown: ReporterRun = async () => "quiet week";

// Stub fetch so fetch_crew/fetch_aviators "succeed" with ESPN-shaped JSON.
function withStubbedFetch<T>(fn: () => Promise<T>): Promise<T> {
  const orig = globalThis.fetch;
  const sched = JSON.stringify({
    events: [
      {
        date: "2026-05-24T21:00Z",
        shortName: "ATL @ CLB",
        competitions: [
          {
            status: { type: { shortDetail: "FT", completed: true, state: "post" } },
            competitors: [
              { team: { abbreviation: "CLB" }, score: "2", winner: true, homeAway: "home" },
              { team: { abbreviation: "ATL" }, score: "0", winner: false, homeAway: "away" },
            ],
          },
        ],
      },
    ],
  });
  globalThis.fetch = (async () => new Response(sched, { status: 200 })) as typeof fetch;
  return fn().finally(() => {
    globalThis.fetch = orig;
  });
}

describe("runSportsEdition (Columbus sports)", () => {
  it("happy path: story → publishes, records covered, the-press-box tag", async () => {
    const stub = await freshDesk("happy");
    const published: Array<{ path: string; md: string }> = [];
    const result = await withStubbedFetch(() =>
      runInDurableObject(stub, async (desk: Desk) => {
        useSeed(desk);
        desk.publish = async (p, m) => {
          published.push({ path: p, md: m });
        };
        const edition = await runSportsEdition(desk, report());
        const covered = await desk.hasCovered("Crew 2-0 ATL 2026-05-24");
        return { edition, covered };
      }),
    );
    expect(result.edition?.title).toBe(story.title);
    expect(result.covered).toBe(true);
    const post = published.find((p) => p.path.includes("/posts/"));
    expect(post).toBeTruthy();
    expect(post!.md).toContain('"the-press-box"');
    expect(post!.md).toContain("**Sources**");
  });

  it("stands down → null, nothing published", async () => {
    const stub = await freshDesk("standdown");
    const published: unknown[] = [];
    const result = await withStubbedFetch(() =>
      runInDurableObject(stub, async (desk: Desk) => {
        useSeed(desk);
        desk.publish = async (...a) => {
          published.push(a);
        };
        const edition = await runSportsEdition(desk, standDown);
        const recent = await desk.recentCovered(20);
        return { edition, recent };
      }),
    );
    expect(result.edition).toBeNull();
    expect(result.recent).toHaveLength(0);
    expect(published).toHaveLength(0);
  });
});
