import type { Desk } from "./desk";
import {
  type Edition,
  type ReporterRun,
  type ReporterTool,
  defaultReporterRun,
  fetchUrlText,
  blogBlock,
} from "./almanac";
import { buildPost, postPath, zonedDay } from "./format";
import { computeCost, type Usage } from "./cost";
import { addLead } from "./board";

/** The wire's finished digest, captured by the submit_digest tool. */
interface Digest {
  title: string;
  summary: string;
  body: string;
  slug: string;
  covered: string[]; // story titles digested today (for memory dedup)
  follow_ups?: string[]; // genuine follow-up questions/topics for the board
}

const HN_TOP = "https://hacker-news.firebaseio.com/v0/topstories.json";
const HN_ITEM = (id: number) => `https://hacker-news.firebaseio.com/v0/item/${id}.json`;

interface HnItem {
  id: number;
  title?: string;
  url?: string;
  score?: number;
  descendants?: number;
  by?: string;
}

/** Top N Hacker News stories as compact JSON (title, links, score, comments). */
export async function fetchTopStories(limit = 30): Promise<string> {
  const idsRes = await fetch(HN_TOP, { headers: { "User-Agent": "rookery-newsroom" } });
  if (!idsRes.ok) return `ERROR fetching top stories: ${idsRes.status}`;
  const ids = (await idsRes.json()) as number[];
  const items = await Promise.all(
    ids.slice(0, limit).map(async (id) => {
      const r = await fetch(HN_ITEM(id), { headers: { "User-Agent": "rookery-newsroom" } });
      if (!r.ok) return null;
      return (await r.json()) as HnItem;
    }),
  );
  const rows = items
    .filter((it): it is HnItem => !!it && !!it.title)
    .map((it) => ({
      title: it.title,
      url: it.url ?? `https://news.ycombinator.com/item?id=${it.id}`,
      hn: `https://news.ycombinator.com/item?id=${it.id}`,
      score: it.score ?? 0,
      comments: it.descendants ?? 0,
      by: it.by ?? "",
    }));
  return JSON.stringify(rows);
}

/**
 * The Wire's shift: a single-model reporter pulls Hacker News, picks the stories
 * that matter, reads deeper where it helps, and files a curated digest via
 * submit_digest. No separate editor phase — the reporter writes the piece. The
 * runner is injectable so tests drive the tools deterministically.
 */
export async function runWireEdition(
  agent: Desk,
  run: ReporterRun = defaultReporterRun,
): Promise<Edition | null> {
  const seed = agent.seed();
  if (!seed) throw new Error(`No seed for desk "${agent.name}"`);

  const recent = await agent.recentCovered(40);
  const today = new Date().toISOString().slice(0, 10);

  let digest: Digest | null = null;

  // Single reporter pass; usage tagged with the desk's reporter model id.
  const usages: Usage[] = [];

  const tools: ReporterTool[] = [
    {
      name: "fetch_top_stories",
      description:
        "The current top ~30 Hacker News stories (JSON: title, url, hn, score, comments, by).",
      parameters: { type: "object", properties: {}, required: [] },
      function: async () => {
        console.log("[tool] fetch_top_stories");
        return fetchTopStories();
      },
    },
    {
      name: "fetch_url",
      description:
        "Fetch a URL's text (an article or HN discussion) to read past the headline. Body is truncated.",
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
      name: "submit_digest",
      description:
        "File today's Hacker News digest. `body` is the full markdown piece (inline links + a " +
        "**Sources** list); `covered` is the list of story titles you wrote about.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "A characterful headline (not 'The Wire: <date>')." },
          summary: { type: "string", description: "One sentence the front page can show." },
          body: {
            type: "string",
            description:
              "The digest in markdown, ending with a **Sources** list. Markdown ONLY: " +
              "do NOT include a YAML frontmatter block (no '---' fences), do NOT repeat the " +
              "title as an H1, and do NOT include title/date/author/tags/summary lines — " +
              "those go in the separate fields.",
          },
          slug: { type: "string", description: "Lowercase words; do not start with 'the-wire'." },
          covered: {
            type: "array",
            description: "Titles of the stories you covered today.",
            items: { type: "string" },
          },
          follow_ups: {
            type: "array",
            description:
              "2+ genuine follow-up questions or research topics this digest raises, for the board.",
            items: { type: "string" },
          },
        },
        required: ["title", "summary", "body", "slug", "covered"],
      },
      function: async (args) => {
        console.log(`[tool] submit_digest: ${String(args.title)}`);
        const covered = Array.isArray(args.covered) ? args.covered.map((c) => String(c)) : [];
        digest = {
          title: String(args.title ?? ""),
          summary: String(args.summary ?? ""),
          body: String(args.body ?? ""),
          slug: String(args.slug ?? ""),
          covered,
          follow_ups: Array.isArray(args.follow_ups)
            ? args.follow_ups.map((f) => String(f)).filter(Boolean)
            : undefined,
        };
        return "ok — digest filed.";
      },
    },
  ];

  const blog = await agent.blogContext();
  const system =
    `${seed.houseRules}\n\n---\n\n${seed.prompt}\n\n---\n\n` +
    blogBlock(blog) +
    `Today is ${today} (UTC). Do NOT repeat any story you've already covered ` +
    `(recent titles): ${JSON.stringify(recent)}. Pull the top stories, pick the ` +
    `3–6 that genuinely matter, read deeper where it helps, then submit_digest. ` +
    `In submit_digest include 2+ genuine follow-up questions or research topics the ` +
    `day's stories raise, for the newsroom's board. ` +
    `Slow day? File a short one — but only submit_digest if there's something ` +
    `worth a reader's time.`;

  await run({
    model: agent.model(agent.reporterModel),
    system,
    prompt: "Work today's Hacker News digest.",
    tools,
    onUsage: (u) => usages.push({ model: agent.reporterModel, ...u }),
  });

  // `digest` is assigned inside the submit_digest closure, which TS can't see —
  // cast so it isn't narrowed to `null`, then the truthiness check narrows it.
  const filed = digest as Digest | null;
  console.log(`[runWireEdition] reporter loop finished; filed=${!!filed}`);
  if (!filed) return null;

  // Tags set in CODE — never trust the model.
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
  const isoDate = zonedDay(date, tz);
  for (const title of filed.covered) {
    await agent.recordCovered({ date: isoDate, slug: e.slug, on_this_day: title, quote: "" });
  }
  // Surface follow-ups as open questions on the shared board, tagged so the
  // right desk can graze them.
  for (const text of filed.follow_ups ?? []) {
    await addLead(agent.board, {
      kind: "question",
      title: text,
      tags: ["tech", "software"],
      created_by: seed.config.name,
      priority: "normal",
    });
  }
  await agent.snapshotMemory();
  console.log(`[runWireEdition] filed="${e.title}"; filed=true`);
  return e;
}
