import { describe, it, expect } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import type { Desk, Seed } from "../src/desk";
import { grazeOnce, pickLead } from "../src/graze";
import { addLead, searchLeads } from "../src/board";
import type { ReporterRun } from "../src/almanac";
import seeds from "../src/seeds.generated.json";

const deskNs = env.Desk as unknown as DurableObjectNamespace<Desk>;
const sportsSeed = (seeds as Record<string, Seed>)["the-press-box"];
const wireSeed = (seeds as Record<string, Seed>)["the-wire"];

async function freshDesk(prefix: string) {
  const name = `${prefix}-${crypto.randomUUID()}`;
  await getAgentByName(deskNs, name);
  return deskNs.get(deskNs.idFromName(name));
}

const post = {
  title: "A Crew Player Shines Abroad",
  summary: "Columbus talent on the world stage.",
  body: "He scored.\n\n**Sources**\n- [ESPN](https://www.espn.com/)\n",
  slug: "crew-player-abroad",
};

function writer(): ReporterRun {
  return async ({ tools }) => {
    await tools.find((t) => t.name === "fetch_url")!.function({ url: "https://www.espn.com/" });
    return tools.find((t) => t.name === "submit_post")!.function(post);
  };
}
const standDown: ReporterRun = async () => "nothing";

function withStubbedFetch<T>(fn: () => Promise<T>): Promise<T> {
  const o = globalThis.fetch;
  globalThis.fetch = (async () => new Response("match recap text", { status: 200 })) as typeof fetch;
  return fn().finally(() => {
    globalThis.fetch = o;
  });
}

describe("grazeOnce (board grazing)", () => {
  it("a suited desk picks its top open lead, writes it, and completes it", async () => {
    const stub = await freshDesk("the-press-box");
    const tok = crypto.randomUUID().slice(0, 8);
    const lead = await addLead(env.BOARD, {
      kind: "question",
      title: `Crew players in the World Cup ${tok}`,
      tags: ["sports", "crew", "world-cup"],
      priority: "high",
    });

    const pub: Array<{ path: string; md: string }> = [];
    const edition = await withStubbedFetch(() =>
      runInDurableObject(stub, async (desk: Desk) => {
        desk.seed = () => sportsSeed;
        desk.publish = async (p, m) => {
          pub.push({ path: p, md: m });
        };
        return grazeOnce(desk, writer());
      }),
    );

    expect(edition?.title).toBe(post.title);
    expect(pub.find((p) => p.path.includes("/posts/"))).toBeTruthy();

    const done = await searchLeads(env.BOARD, { status: "done", query: tok });
    const row = done.find((l) => l.id === lead.id);
    expect(row?.status).toBe("done");
    expect(row?.post_url).toContain("/d/the-press-box-");
  });

  it("pickLead matches a desk by interest tags and ignores unsuited leads", async () => {
    const token = crypto.randomUUID().slice(0, 8);
    // A tech-only lead; the press box (sports tags) must NOT pick it.
    await addLead(env.BOARD, {
      kind: "question",
      title: `A pure software question ${token}`,
      tags: [`software-${token}`], // intentionally non-matching unique tag
    });
    const stub = await freshDesk("the-press-box");
    const picked = await runInDurableObject(stub, async (desk: Desk) => {
      desk.seed = () => sportsSeed;
      return pickLead(desk);
    });
    // It may pick some OTHER pre-existing sports lead, but never this token lead.
    expect(picked?.title.includes(token)).not.toBe(true);
  });

  it("stands down when the reporter never submits (lead was claimed but no post)", async () => {
    const stub = await freshDesk("the-wire");
    await addLead(env.BOARD, {
      kind: "question",
      title: `A wire-tagged lead ${crypto.randomUUID()}`,
      tags: ["tech", "ai"],
    });
    const pub: unknown[] = [];
    const edition = await withStubbedFetch(() =>
      runInDurableObject(stub, async (desk: Desk) => {
        desk.seed = () => wireSeed;
        desk.publish = async (...a) => {
          pub.push(a);
        };
        return grazeOnce(desk, standDown);
      }),
    );
    expect(edition).toBeNull();
    expect(pub).toHaveLength(0);
  });
});
