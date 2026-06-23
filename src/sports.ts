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

/** Marty's finished story, captured by submit_story. */
interface Story {
  title: string;
  summary: string;
  body: string;
  slug: string;
  covered: string[]; // game identities covered (for memory dedup)
  follow_ups?: string[]; // genuine follow-up questions/topics for the board
}

// ESPN's public, no-key JSON. Columbus Crew (MLS) and Columbus Aviators (UFL).
const CREW_SCHEDULE =
  "https://site.api.espn.com/apis/site/v2/sports/soccer/usa.1/teams/183/schedule";
const AVIATORS_SCHEDULE =
  "https://site.api.espn.com/apis/site/v2/sports/football/ufl/teams/132261/schedule";
// ESPN's public World Cup scoreboard (no key). `fifa.world` is the league slug;
// the scoreboard returns the current/recent matchday's events. Timely for the
// 2026 home World Cup — we surface the USMNT angle and Crew players abroad.
const WORLD_CUP_SCOREBOARD =
  "https://site.api.espn.com/apis/site/v2/sports/soccer/fifa.world/scoreboard";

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
    const logos = comps
      .map((x) => ({ team: x.team?.abbreviation ?? null, href: x.team?.logo ?? x.team?.logos?.[0]?.href ?? null }))
      .filter((l) => l.href);
    return {
      date: e.date as string,
      name: (e.shortName ?? e.name) as string,
      status: (st.shortDetail ?? st.description ?? "") as string,
      completed: !!st.completed || st.state === "post",
      score,
      winner,
      logos,
    };
  });
  const recent = rows.filter((r) => r.completed).slice(-5);
  const upcoming = rows.filter((r) => !r.completed).slice(0, 3);
  return JSON.stringify({ team, recent, upcoming });
}

/**
 * Pull the World Cup scoreboard and reduce it to compact recent/upcoming matches
 * (same shape as fetchSchedule) plus a flag for matches the USA is in — so Marty
 * gets the USMNT angle without the full ESPN blob. The scoreboard's `events`
 * carry `competitions[0].competitors[]` like the team schedule does.
 */
export async function fetchWorldCup(): Promise<string> {
  const r = await fetch(WORLD_CUP_SCOREBOARD, { headers: { "User-Agent": "rookery-newsroom" } });
  if (!r.ok) return `ERROR fetching World Cup scoreboard: ${r.status}`;
  let j: { events?: unknown[] };
  try {
    j = (await r.json()) as { events?: unknown[] };
  } catch {
    return `ERROR parsing World Cup scoreboard`;
  }
  const events = Array.isArray(j.events) ? j.events : [];
  const rows = events.map((raw) => {
    const e = raw as Record<string, any>;
    const c = (e.competitions?.[0] ?? {}) as Record<string, any>;
    const st = (c.status?.type ?? {}) as Record<string, any>;
    const comps = (c.competitors ?? []) as Record<string, any>[];
    const score = comps
      .map((x) => `${x.team?.abbreviation ?? x.team?.name ?? "?"} ${x.score ?? ""}`.trim())
      .join(" – ");
    const winner = comps.find((x) => x.winner)?.team?.abbreviation ?? null;
    const usa = comps.some((x) => {
      const ab = String(x.team?.abbreviation ?? "").toUpperCase();
      const nm = String(x.team?.name ?? x.team?.displayName ?? "").toLowerCase();
      return ab === "USA" || nm.includes("united states");
    });
    return {
      date: e.date as string,
      name: (e.shortName ?? e.name) as string,
      status: (st.shortDetail ?? st.description ?? "") as string,
      completed: !!st.completed || st.state === "post",
      score,
      winner,
      usmnt: usa,
      logos: comps
        .map((x) => ({ team: x.team?.abbreviation ?? null, href: x.team?.logo ?? x.team?.logos?.[0]?.href ?? null }))
        .filter((l) => l.href),
    };
  });
  const recent = rows.filter((r) => r.completed).slice(-6);
  const upcoming = rows.filter((r) => !r.completed).slice(0, 6);
  return JSON.stringify({ competition: "FIFA World Cup", recent, upcoming });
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
      name: "fetch_world_cup",
      description:
        "FIFA World Cup recent results + upcoming matches (compact JSON), with a usmnt flag on " +
        "each match the USA is in. Use for USMNT and general World Cup coverage.",
      parameters: { type: "object", properties: {}, required: [] },
      function: async () => {
        console.log("[tool] fetch_world_cup");
        return fetchWorldCup();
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
          body: {
            type: "string",
            description:
              "Newspaper-sized markdown; include a scores table + Sources. Markdown ONLY: " +
              "do NOT include a YAML frontmatter block (no '---' fences), do NOT repeat the " +
              "title as an H1, and do NOT include title/date/author/tags/summary lines — " +
              "those go in the separate fields.",
          },
          slug: { type: "string", description: "Lowercase words; do not start with 'the-press-box'." },
          covered: {
            type: "array",
            description: "Games covered today, each a short identity string.",
            items: { type: "string" },
          },
          follow_ups: {
            type: "array",
            description:
              "2+ genuine follow-up questions or research topics this page raises, for the board.",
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
          follow_ups: Array.isArray(args.follow_ups)
            ? args.follow_ups.map((f) => String(f)).filter(Boolean)
            : undefined,
        };
        return "ok — story filed.";
      },
    },
  ];

  const blog = await agent.blogContext();
  const system =
    `${seed.houseRules}\n\n---\n\n${seed.prompt}\n\n---\n\n` +
    blogBlock(blog) +
    `Today is ${today} (UTC). Pull the local teams first (fetch_crew and fetch_aviators), ` +
    `and ALSO check fetch_world_cup — it's a 2026 home World Cup, so it's timely. Cover the ` +
    `USMNT and general World Cup story, and especially any Columbus Crew players appearing ` +
    `for their national teams (Steve wants Crew-players-abroad coverage). ` +
    `There is almost always something to write — lead with the most recent result or ` +
    `the next fixture, whichever is closer; the Crew (MLS) is mid-season and will have ` +
    `one. Include a small scores **table**, and **embed a relevant image** near the ` +
    `top — a team crest (logo URLs are in the fetched data as \`logos\`) or a match/` +
    `player photo (an og:image from an ESPN page you fetch) — as markdown ` +
    `![caption](url); use a real URL, never invent one. Keep it newspaper-sized, then call ` +
    `submit_story promptly — don't over-fetch. In submit_story include 2+ genuine ` +
    `follow-up questions or research topics this page raises, for the newsroom's board. ` +
    `Do NOT re-cover games already in recent: ` +
    `${JSON.stringify(recent)}. Stand down ONLY if the local teams are in a true off-season ` +
    `AND there's no World Cup match in range.`;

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
  // Surface follow-ups as open questions on the shared board, tagged for the
  // sports desk to graze later.
  for (const text of filed.follow_ups ?? []) {
    await addLead(agent.board, {
      kind: "question",
      title: text,
      tags: ["sports", "columbus", "crew"],
      created_by: seed.config.name,
      priority: "normal",
    });
  }
  await agent.snapshotMemory();
  console.log(`[runSportsEdition] filed="${e.title}"; filed=true`);
  return e;
}
