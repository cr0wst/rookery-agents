import type { Desk } from "./desk";
import {
  type Edition,
  type ReporterRun,
  type ReporterTool,
  defaultReporterRun,
  fetchUrlText,
} from "./almanac";
import { buildPost, postPath, zonedDay } from "./format";
import { computeCost, type Usage } from "./cost";

/** Marty's finished story, captured by submit_story. */
interface Story {
  title: string;
  summary: string;
  body: string;
  slug: string;
  covered: string[]; // game identities covered (for memory dedup)
}

// ESPN's public, no-key JSON. Columbus Crew (MLS) and Columbus Aviators (UFL).
const CREW_SCHEDULE =
  "https://site.api.espn.com/apis/site/v2/sports/soccer/usa.1/teams/183/schedule";
const AVIATORS_SCHEDULE =
  "https://site.api.espn.com/apis/site/v2/sports/football/ufl/teams/132261/schedule";

/** Pull a team's schedule and reduce it to a compact recent/upcoming summary so
 *  the model gets clean facts (not a huge JSON blob). */
async function fetchSchedule(url: string, team: string): Promise<string> {
  const r = await fetch(url, { headers: { "User-Agent": "rookery-newsroom" } });
  if (!r.ok) return `ERROR fetching ${team} schedule: ${r.status}`;
  let j: { events?: unknown[] };
  try {
    j = (await r.json()) as { events?: unknown[] };
  } catch {
    return `ERROR parsing ${team} schedule`;
  }
  const events = Array.isArray(j.events) ? j.events : [];
  const rows = events.map((raw) => {
    const e = raw as Record<string, any>;
    const c = (e.competitions?.[0] ?? {}) as Record<string, any>;
    const st = (c.status?.type ?? {}) as Record<string, any>;
    const comps = (c.competitors ?? []) as Record<string, any>[];
    const score = comps
      .map((x) => `${x.team?.abbreviation ?? "?"} ${x.score ?? ""}`.trim())
      .join(" – ");
    const winner = comps.find((x) => x.winner)?.team?.abbreviation ?? null;
    return {
      date: e.date as string,
      name: (e.shortName ?? e.name) as string,
      status: (st.shortDetail ?? st.description ?? "") as string,
      completed: !!st.completed || st.state === "post",
      score,
      winner,
    };
  });
  const recent = rows.filter((r) => r.completed).slice(-5);
  const upcoming = rows.filter((r) => !r.completed).slice(0, 3);
  return JSON.stringify({ team, recent, upcoming });
}

/**
 * The Press Box shift: Marty Swift pulls the Crew and the Aviators, leads with
 * what actually happened (or the big game ahead), and files a tight, newspaper-
 * sized sports page with a scores table. Single-model reporter; the runner is
 * injectable so tests drive the tools deterministically.
 */
export async function runSportsEdition(
  agent: Desk,
  run: ReporterRun = defaultReporterRun,
): Promise<Edition | null> {
  const seed = agent.seed();
  if (!seed) throw new Error(`No seed for desk "${agent.name}"`);

  const recent = await agent.recentCovered(40);
  const today = new Date().toISOString().slice(0, 10);

  let story: Story | null = null;
  const usages: Usage[] = [];

  const tools: ReporterTool[] = [
    {
      name: "fetch_crew",
      description: "Columbus Crew (MLS) recent results + upcoming fixtures (compact JSON).",
      parameters: { type: "object", properties: {}, required: [] },
      function: async () => {
        console.log("[tool] fetch_crew");
        return fetchSchedule(CREW_SCHEDULE, "Columbus Crew");
      },
    },
    {
      name: "fetch_aviators",
      description: "Columbus Aviators (UFL) recent results + upcoming games (compact JSON).",
      parameters: { type: "object", properties: {}, required: [] },
      function: async () => {
        console.log("[tool] fetch_aviators");
        return fetchSchedule(AVIATORS_SCHEDULE, "Columbus Aviators");
      },
    },
    {
      name: "fetch_url",
      description:
        "Fetch a URL's text (an ESPN recap or team page) for color or a quote. Body is truncated.",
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
      name: "submit_story",
      description:
        "File today's Columbus sports page. `body` is newspaper-sized markdown with a scores " +
        "**table** and a **Sources** list; `covered` lists the games you wrote about (e.g. " +
        "'Crew 2-0 ATL 2026-05-24') so you don't repeat them.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "A characterful headline (not 'The Press Box: <date>')." },
          summary: { type: "string", description: "One sentence the front page can show." },
          body: { type: "string", description: "Newspaper-sized markdown; include a scores table + Sources." },
          slug: { type: "string", description: "Lowercase words; do not start with 'the-press-box'." },
          covered: {
            type: "array",
            description: "Games covered today, each a short identity string.",
            items: { type: "string" },
          },
        },
        required: ["title", "summary", "body", "slug", "covered"],
      },
      function: async (args) => {
        console.log(`[tool] submit_story: ${String(args.title)}`);
        const covered = Array.isArray(args.covered) ? args.covered.map((c) => String(c)) : [];
        story = {
          title: String(args.title ?? ""),
          summary: String(args.summary ?? ""),
          body: String(args.body ?? ""),
          slug: String(args.slug ?? ""),
          covered,
        };
        return "ok — story filed.";
      },
    },
  ];

  const system =
    `${seed.houseRules}\n\n---\n\n${seed.prompt}\n\n---\n\n` +
    `Today is ${today} (UTC). Pull BOTH teams first (fetch_crew and fetch_aviators). ` +
    `There is almost always something to write — lead with the most recent result or ` +
    `the next fixture, whichever is closer; the Crew (MLS) is mid-season and will have ` +
    `one. Include a small scores **table**, keep it newspaper-sized, then call ` +
    `submit_story promptly — don't over-fetch. Do NOT re-cover games already in recent: ` +
    `${JSON.stringify(recent)}. Stand down ONLY if both teams are in a true off-season ` +
    `with no game for weeks either direction.`;

  await run({
    model: agent.model(agent.reporterModel),
    system,
    prompt: "Work today's Columbus sports page.",
    tools,
    onUsage: (u) => usages.push({ model: agent.reporterModel, ...u }),
  });

  const filed = story as Story | null;
  console.log(`[runSportsEdition] reporter loop finished; filed=${!!filed}`);
  if (!filed) return null;

  const e: Edition = {
    title: filed.title,
    summary: filed.summary,
    body: filed.body,
    slug: filed.slug,
    tags: [seed.id, "columbus", "sports"],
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
  for (const g of filed.covered) {
    await agent.recordCovered({ date: isoDate, slug: e.slug, on_this_day: g, quote: "" });
  }
  await agent.snapshotMemory();
  console.log(`[runSportsEdition] filed="${e.title}"; filed=true`);
  return e;
}
