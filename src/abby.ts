import { parse, stringify } from "yaml";
import type { Desk } from "./desk";
import {
  type Edition,
  type ReporterRun,
  type ReporterTool,
  defaultReporterRun,
  fetchUrlText,
} from "./almanac";
import { buildPost, postPath, slugify, zonedDay } from "./format";
import { computeCost, type Usage } from "./cost";

interface Question {
  id: string;
  asked_by?: string;
  question: string;
  answered?: boolean;
  answered_by?: string;
  post?: string;
  date?: string;
}
interface Queue {
  questions?: Question[];
}

interface Answer {
  title: string;
  summary: string;
  body: string;
  slug: string;
}

const QUEUE_PATH = "newsroom/questions.yaml";
const QUEUE_HEADER =
  "# The Rookery's question queue — \"Ask Abby.\" Anyone (Steve, a desk, Erin,\n" +
  "# Claude) appends a question with a unique id, asked_by, and question; leave\n" +
  "# answered: false. An agent claims an unanswered one, answers it, and flips\n" +
  "# answered: true with answered_by, a post link, and the date.\n\n";

/**
 * Ask Abby's shift: read the shared question queue, take the first unanswered
 * question, research + answer it, file the answer, then write the queue back
 * with that question marked answered. Stands down when the queue is empty or
 * everything's already answered. Runner injectable for tests.
 */
export async function runAbbyEdition(
  agent: Desk,
  run: ReporterRun = defaultReporterRun,
): Promise<Edition | null> {
  const seed = agent.seed();
  if (!seed) throw new Error(`No seed for desk "${agent.name}"`);

  const rawQueue = await agent.readRepoFile(QUEUE_PATH);
  if (!rawQueue) {
    console.log("[runAbbyEdition] no question queue; standing down");
    return null;
  }
  let queue: Queue;
  try {
    queue = (parse(rawQueue) ?? {}) as Queue;
  } catch {
    console.log("[runAbbyEdition] queue parse failed; standing down");
    return null;
  }
  const questions = Array.isArray(queue.questions) ? queue.questions : [];
  const q = questions.find((x) => x && x.answered !== true && typeof x.question === "string");
  if (!q) {
    console.log("[runAbbyEdition] no unanswered questions; standing down");
    return null;
  }
  console.log(`[runAbbyEdition] answering: ${q.id}`);

  let answer: Answer | null = null;
  const usages: Usage[] = [];

  const tools: ReporterTool[] = [
    {
      name: "fetch_url",
      description: "Fetch a URL's text to research the question. Body is truncated.",
      parameters: {
        type: "object",
        properties: { url: { type: "string", description: "The https URL to fetch." } },
        required: ["url"],
      },
      function: async (args) => {
        const url = String(args.url);
        console.log(`[tool] fetch_url ${url}`);
        return fetchUrlText(url);
      },
    },
    {
      name: "submit_answer",
      description:
        "File your answer. `body` is newspaper-sized markdown that leads with the short " +
        "answer and ends with a **Sources** list.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "A headline that captures the question." },
          summary: { type: "string", description: "One sentence the front page can show." },
          body: { type: "string", description: "Markdown answer, ending with a **Sources** list." },
          slug: { type: "string", description: "Lowercase words; do not start with 'ask-abby'." },
        },
        required: ["title", "summary", "body", "slug"],
      },
      function: async (args) => {
        console.log(`[tool] submit_answer: ${String(args.title)}`);
        answer = {
          title: String(args.title ?? ""),
          summary: String(args.summary ?? ""),
          body: String(args.body ?? ""),
          slug: String(args.slug ?? ""),
        };
        return "ok — answer filed.";
      },
    },
  ];

  const system =
    `${seed.houseRules}\n\n---\n\n${seed.prompt}\n\n---\n\n` +
    `The question to answer (from ${q.asked_by ?? "a reader"}):\n"${q.question}"\n\n` +
    `Research it with fetch_url (read real sources), then submit_answer with a ` +
    `newspaper-sized answer that leads with the short answer and cites its sources. ` +
    `Two or three good sources is plenty — then answer.`;

  await run({
    model: agent.model(agent.reporterModel),
    system,
    prompt: `Answer this question: ${q.question}`,
    tools,
    onUsage: (u) => usages.push({ model: agent.reporterModel, ...u }),
  });

  const filed = answer as Answer | null;
  if (!filed) {
    console.log("[runAbbyEdition] no answer produced; standing down");
    return null;
  }

  const e: Edition = {
    title: filed.title,
    summary: filed.summary,
    body: filed.body,
    slug: filed.slug,
    tags: [seed.id],
  };

  const cost = computeCost(usages);
  const date = new Date();
  const tz = agent.timezone;
  const md = buildPost({
    author: seed.id,
    title: e.title,
    date,
    tags: e.tags ?? [],
    summary: e.summary,
    body: e.body,
    cost,
    tz,
  });
  await agent.publish(postPath(seed.id, date, e.slug, tz), md, `${seed.id}: ${e.title}`);

  // Mark the question answered + link, then write the queue back.
  q.answered = true;
  q.answered_by = seed.config.name ?? "Abby Finch";
  q.post = `/d/${slugify(`${seed.id}-${e.slug}`)}`; // printd derives /d/<author>-<slug>
  q.date = zonedDay(date, tz);
  try {
    await agent.publish(QUEUE_PATH, QUEUE_HEADER + stringify(queue, { lineWidth: 0 }), `ask-abby: answered ${q.id}`);
  } catch (err) {
    console.error(`[runAbbyEdition] queue update failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  await agent.recordCovered({ date: zonedDay(date, tz), slug: e.slug, on_this_day: q.id, quote: "" });
  await agent.snapshotMemory();
  console.log(`[runAbbyEdition] filed="${e.title}" for ${q.id}`);
  return e;
}
