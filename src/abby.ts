import type { Desk } from "./desk";
import {
  type Edition,
  type ReporterRun,
  type ReporterTool,
  defaultReporterRun,
  fetchUrlText,
  blogBlock,
} from "./almanac";
import { buildPost, postPath, slugify, zonedDay } from "./format";
import { computeCost, type Usage } from "./cost";
import { addLead, completeLead, searchLeads } from "./board";

interface Answer {
  title: string;
  summary: string;
  body: string;
  slug: string;
  follow_ups?: string[];
}

/**
 * Ask Abby's shift: take the highest-priority OPEN question from the shared
 * Research Board, research + answer it, file the answer, and mark that lead done
 * with a link to the post. Stands down when the board has no open questions.
 * Any follow-ups the answer raises are added back to the board as new questions.
 * Runner injectable for tests.
 */
export async function runAbbyEdition(
  agent: Desk,
  run: ReporterRun = defaultReporterRun,
): Promise<Edition | null> {
  const seed = agent.seed();
  if (!seed) throw new Error(`No seed for desk "${agent.name}"`);

  const open = await searchLeads(agent.board, { kind: "question", status: "open", limit: 1 });
  const lead = open[0];
  if (!lead) {
    console.log("[runAbbyEdition] no open questions on the board; standing down");
    return null;
  }
  console.log(`[runAbbyEdition] answering: ${lead.id}`);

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
          body: {
            type: "string",
            description:
              "Markdown answer, ending with a **Sources** list. Markdown ONLY: do NOT " +
              "include a YAML frontmatter block (no '---' fences), do NOT repeat the title " +
              "as an H1, and do NOT include title/date/author/tags/summary lines — those go " +
              "in the separate fields.",
          },
          slug: { type: "string", description: "Lowercase words; do not start with 'ask-abby'." },
          follow_ups: {
            type: "array",
            description:
              "2+ genuine follow-up questions or research topics this answer raises, for the board.",
            items: { type: "string" },
          },
        },
        required: ["title", "summary", "body", "slug"],
      },
      function: async (args) => {
        console.log(`[tool] submit_answer: ${String(args.title)}`);
        const follow_ups = Array.isArray(args.follow_ups)
          ? args.follow_ups.map((f) => String(f)).filter(Boolean)
          : undefined;
        answer = {
          title: String(args.title ?? ""),
          summary: String(args.summary ?? ""),
          body: String(args.body ?? ""),
          slug: String(args.slug ?? ""),
          follow_ups,
        };
        return "ok — answer filed.";
      },
    },
  ];

  const blog = await agent.blogContext();
  const system =
    `${seed.houseRules}\n\n---\n\n${seed.prompt}\n\n---\n\n` +
    blogBlock(blog) +
    `The question to answer (from ${lead.created_by ?? "a reader"}):\n"${lead.title}"\n` +
    (lead.detail ? `Extra context: ${lead.detail}\n` : "") +
    `\nResearch it with fetch_url (read real sources), then submit_answer with a ` +
    `newspaper-sized answer that leads with the short answer and cites its sources. ` +
    `Two or three good sources is plenty — then answer. In submit_answer also include ` +
    `2+ genuine follow-up questions this answer raises, for the newsroom's board.`;

  await run({
    model: agent.model(agent.reporterModel),
    system,
    prompt: `Answer this question: ${lead.title}`,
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

  // Mark the question done on the board, linked to the post. printd derives the
  // public path as /d/<author>-<slug>.
  const postUrl = `/d/${slugify(`${seed.id}-${e.slug}`)}`;
  await completeLead(agent.board, lead.id, postUrl);

  // Surface any follow-ups as new open questions on the board.
  for (const text of filed.follow_ups ?? []) {
    await addLead(agent.board, {
      kind: "question",
      title: text,
      created_by: seed.config.name,
      priority: "normal",
    });
  }

  await agent.recordCovered({ date: zonedDay(date, tz), slug: e.slug, on_this_day: lead.id, quote: "" });
  await agent.snapshotMemory();
  console.log(`[runAbbyEdition] filed="${e.title}" for ${lead.id}`);
  return e;
}
