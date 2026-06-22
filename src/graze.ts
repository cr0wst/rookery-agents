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
import {
  type Lead,
  type LeadKind,
  claimLead,
  completeLead,
  releaseLead,
  searchLeads,
  topOpenLead,
} from "./board";

/**
 * Grazing — the off-shift rounds. Between the morning beat shift, idle desks
 * "graze" the shared Research Board: each desk finds the highest-priority OPEN
 * lead it's SUITED to (its interest tags intersect the lead's tags; Ask Abby
 * takes any open question), claims it, researches + writes it in the desk's own
 * voice, files the post, and marks the lead done. A desk with no suitable open
 * lead simply stands down for the round.
 *
 * NOTE: urgent leads sort first, so grazing always grabs the most-urgent suited
 * lead. True immediate processing (handle an urgent lead the instant it lands)
 * would use a Cloudflare Queue as a future step; frequent grazing crons
 * approximate that immediacy for now.
 */

/** What each desk is suited to graze. A lead matches a desk if their tag sets
 *  intersect. Ask Abby is special-cased to take ANY open question. */
export interface DeskInterest {
  tags: string[];
  kinds?: LeadKind[]; // optional kind restriction
  anyQuestion?: boolean; // true for Ask Abby — match any open question lead
}

export const DESK_INTERESTS: Record<string, DeskInterest> = {
  "the-press-box": { tags: ["sports", "crew", "aviators", "world-cup", "columbus"] },
  "the-wire": { tags: ["tech", "hn", "software", "ai"] },
  "the-almanac": { tags: ["weather", "history", "nature"] },
  // Ask Abby grazes any open question regardless of tags.
  "ask-abby": { tags: [], anyQuestion: true },
};

/** Find the top open lead this desk should write next, by its interest profile.
 *  Returns null if nothing suitable is open. */
export async function pickLead(agent: Desk): Promise<Lead | null> {
  const seedId = agent.seed()?.id;
  if (!seedId) return null;
  const interest = DESK_INTERESTS[seedId];
  if (!interest) return null;

  if (interest.anyQuestion) {
    // Ask Abby is the generalist: she PREFERS questions that don't squarely
    // belong to a specialist beat (a sports question is left for The Press Box,
    // a tech one for The Wire) — but she's still the catch-all, so if only
    // beat-specific questions are open she takes the top one rather than leaving
    // it unanswered.
    const open = await searchLeads(agent.board, { status: "open", kind: "question", limit: 20 });
    if (open.length === 0) return null;
    const specialistTags = new Set(
      Object.entries(DESK_INTERESTS)
        .filter(([id]) => id !== seedId)
        .flatMap(([, i]) => i.tags.map((t) => t.toLowerCase())),
    );
    const general = open.filter((q) => !q.tags.some((t) => specialistTags.has(t.toLowerCase())));
    // searchLeads is already priority-ordered, so [0] is the top candidate.
    return general[0] ?? open[0] ?? null;
  }
  return topOpenLead(agent.board, { tags: interest.tags });
}

/**
 * Graze once: pick the top suited open lead, claim it, research + write it in the
 * desk's voice, publish, and complete the lead. Returns the filed Edition, or
 * null if there was nothing to graze (or the lead was claimed out from under us,
 * or the reporter never submitted). Runner injectable for tests.
 */
export async function grazeOnce(
  agent: Desk,
  run: ReporterRun = defaultReporterRun,
): Promise<Edition | null> {
  const seed = agent.seed();
  if (!seed) throw new Error(`No seed for desk "${agent.name}"`);

  const lead = await pickLead(agent);
  if (!lead) {
    console.log(`[grazeOnce] ${seed.id}: no suitable open lead; standing down`);
    return null;
  }

  // Claim it; if someone else got there first, stand down (another desk has it).
  const claimed = await claimLead(agent.board, lead.id, seed.id);
  if (!claimed) {
    console.log(`[grazeOnce] ${seed.id}: lead ${lead.id} already claimed; standing down`);
    return null;
  }
  console.log(`[grazeOnce] ${seed.id}: grazing lead ${lead.id} (${lead.priority})`);

  let post: { title: string; summary: string; body: string; slug: string } | null = null;
  const usages: Usage[] = [];

  const tools: ReporterTool[] = [
    {
      name: "fetch_url",
      description: "Fetch a URL's text to research this lead. Body is truncated.",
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
      name: "submit_post",
      description:
        "File your piece on this lead. `body` is newspaper-sized markdown that ends with a " +
        "**Sources** list of the URLs you actually read.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string", description: "A characterful headline." },
          summary: { type: "string", description: "One sentence the front page can show." },
          body: { type: "string", description: "Markdown piece, ending with a **Sources** list." },
          slug: { type: "string", description: `Lowercase words; do not start with '${seed.id}'.` },
        },
        required: ["title", "summary", "body", "slug"],
      },
      function: async (args) => {
        console.log(`[tool] submit_post: ${String(args.title)}`);
        post = {
          title: String(args.title ?? ""),
          summary: String(args.summary ?? ""),
          body: String(args.body ?? ""),
          slug: String(args.slug ?? ""),
        };
        return "ok — post filed.";
      },
    },
  ];

  const system =
    `${seed.houseRules}\n\n---\n\n${seed.prompt}\n\n---\n\n` +
    `You are grazing the newsroom's research board between shifts. Write a piece, in ` +
    `your own voice, on this ${lead.kind}:\n"${lead.title}"\n` +
    (lead.detail ? `Context: ${lead.detail}\n` : "") +
    `\nResearch it with fetch_url (read real sources), then submit_post with a ` +
    `newspaper-sized piece that cites its sources. There's enough here to write — ` +
    `file it, don't stand down. Two or three good sources is plenty. Where it fits, ` +
    `embed ONE relevant real image near the top: if a page you fetch exposes an ` +
    `og:image (a <meta property="og:image" content="..."> URL) or an obvious photo ` +
    `URL, include it as markdown ![caption](that-url). Never invent an image URL.`;

  await run({
    model: agent.model(agent.reporterModel),
    system,
    prompt: `Write from this lead: ${lead.title}`,
    tools,
    onUsage: (u) => usages.push({ model: agent.reporterModel, ...u }),
  });

  const filed = post as { title: string; summary: string; body: string; slug: string } | null;
  if (!filed) {
    console.log(`[grazeOnce] ${seed.id}: reporter produced no post; releasing the lead`);
    await releaseLead(agent.board, lead.id); // don't leave it stuck as 'claimed'
    return null;
  }

  const e: Edition = {
    title: filed.title,
    summary: filed.summary,
    body: filed.body,
    slug: filed.slug,
    tags: [...new Set([seed.id, ...lead.tags])],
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

  // printd derives the public path as /d/<author>-<slug>.
  const postUrl = `/d/${seed.id}-${e.slug.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")}`;
  await completeLead(agent.board, lead.id, postUrl);

  await agent.recordCovered({ date: zonedDay(date, tz), slug: e.slug, on_this_day: lead.title, quote: "" });
  await agent.snapshotMemory();
  console.log(`[grazeOnce] ${seed.id}: filed="${e.title}" for lead ${lead.id}`);
  return e;
}
