import { describe, it, expect } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import { parse } from "yaml";
import type { Desk, Seed } from "../src/desk";
import { runAbbyEdition } from "../src/abby";
import type { ReporterRun } from "../src/almanac";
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

const QUEUE = `questions:
  - id: q1
    asked_by: Steve
    question: "Why is the sky blue?"
    answered: false
  - id: q2
    asked_by: Claude
    question: "Already answered?"
    answered: true
`;

const answer = {
  title: "Why the Sky Is Blue",
  summary: "Rayleigh scattering, mostly.",
  body: "Short answer: scattering.\n\n**Sources**\n- [NASA](https://science.nasa.gov/)\n",
  slug: "why-the-sky-is-blue",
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

describe("runAbbyEdition (Ask Abby)", () => {
  it("answers the first unanswered question, publishes, and marks the queue", async () => {
    const stub = await freshDesk("happy");
    const pub: Array<{ path: string; md: string }> = [];
    const edition = await withStubbedFetch(() =>
      runInDurableObject(stub, async (desk: Desk) => {
        useSeed(desk);
        desk.readRepoFile = async () => QUEUE;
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

    const queueWrite = pub.find((p) => p.path.endsWith("questions.yaml"));
    expect(queueWrite).toBeTruthy();
    const parsed = parse(queueWrite!.md) as { questions: Record<string, unknown>[] };
    const q1 = parsed.questions.find((x) => x.id === "q1")!;
    expect(q1.answered).toBe(true);
    expect(q1.answered_by).toBe("Abby Finch");
    expect(String(q1.post)).toContain("/d/ask-abby-");
  });

  it("stands down when nothing is unanswered", async () => {
    const stub = await freshDesk("empty");
    const pub: unknown[] = [];
    const edition = await runInDurableObject(stub, async (desk: Desk) => {
      useSeed(desk);
      desk.readRepoFile = async () => "questions:\n  - id: q\n    question: x\n    answered: true\n";
      desk.publish = async (...a) => {
        pub.push(a);
      };
      return runAbbyEdition(desk, reply());
    });
    expect(edition).toBeNull();
    expect(pub).toHaveLength(0);
  });
});
