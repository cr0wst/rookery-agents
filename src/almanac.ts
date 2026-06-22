import { runWithTools } from "@cloudflare/ai-utils";
import type { Desk } from "./desk";
import { buildPost, postPath } from "./format";

/** A finished edition the model submits via the `file_edition` tool. */
export interface Edition {
  title: string;
  summary: string;
  body: string;
  on_this_day: string;
  quote: string;
  slug: string;
  tags?: string[];
}

/**
 * The shape `runEdition` needs from a tool loop. The real implementation is
 * `defaultRunner` (wraps `runWithTools` against Workers AI). Tests inject a
 * deterministic fake that drives the supplied tools directly — no live AI.
 *
 * `ai` is the `env.AI` binding and `model` the model id; both are typed loosely
 * (`unknown`/`string`) so the global runtime `Ai` type and the `Ai` type bundled
 * inside `@cloudflare/ai-utils` don't clash here — `defaultRunner` casts at the
 * `runWithTools` boundary.
 */
export type ToolRunner = (args: {
  ai: unknown;
  model: string;
  messages: RoleScopedChatInput[];
  tools: AiTextGenerationToolInputWithFunction[];
}) => Promise<unknown>;

/**
 * The library's tool shape: the inner `function` object (name/description/
 * parameters) plus an executable `function(args) => Promise<string>`. We mirror
 * the `@cloudflare/ai-utils` `AiTextGenerationToolInputWithFunction` type here
 * (without importing it) so `defaultRunner` and the fake runner agree.
 */
export interface AiTextGenerationToolInputWithFunction {
  name: string;
  description: string;
  parameters: {
    type: "object";
    properties: Record<string, { type: string; description?: string; items?: unknown }>;
    required: string[];
  };
  function: (args: Record<string, unknown>) => Promise<string>;
}

const FORECAST_FIELDS =
  "temperature_2m_max,temperature_2m_min,precipitation_probability_max,weather_code";

/** Today's forecast as raw JSON text, straight from Open-Meteo (no API key). */
export async function fetchForecast(lat: number, lon: number): Promise<string> {
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    `&daily=${FORECAST_FIELDS}&timezone=auto`;
  const r = await fetch(url);
  if (!r.ok) throw new Error(`Open-Meteo ${r.status}`);
  return await r.text();
}

/**
 * True for hosts the desk must never fetch — loopback, private ranges, and
 * link-local (incl. the 169.254.169.254 cloud-metadata address). A defence-in-
 * depth guard against the model being steered at an internal target; it can't
 * stop DNS-rebinding, which is out of scope for this trusted single-desk setup.
 */
function isBlockedHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  if (h === "::1" || h.startsWith("fe80") || h.startsWith("fc") || h.startsWith("fd")) return true;
  const m = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (m) {
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (a === 0 || a === 127 || a === 10) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 169 && b === 254) return true;
  }
  return false;
}

/** Fetch a URL's text body, truncated so it can't blow the model's context. */
export async function fetchUrlText(url: string, limit = 8000): Promise<string> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return `ERROR fetching ${url}: invalid URL`;
  }
  if (u.protocol !== "https:") return `ERROR fetching ${url}: only https URLs are allowed`;
  if (isBlockedHost(u.hostname)) return `ERROR fetching ${url}: host not allowed`;
  const r = await fetch(u, { headers: { "User-Agent": "rookery-newsroom" } });
  if (!r.ok) return `ERROR fetching ${url}: ${r.status}`;
  const body = await r.text();
  return body.slice(0, limit);
}

/** The default runner: a real Workers AI tool-calling loop, bounded to 6 hops. */
export const defaultRunner: ToolRunner = ({ ai, model, messages, tools }) =>
  runWithTools(
    // The runtime `Ai` binding and ai-utils' bundled `Ai`/model types are
    // structurally identical but nominally distinct across the two copies of
    // @cloudflare/workers-types; cast at this single boundary.
    ai as Parameters<typeof runWithTools>[0],
    model as Parameters<typeof runWithTools>[1],
    { messages, tools: tools as Parameters<typeof runWithTools>[2]["tools"] },
    { maxRecursiveToolRuns: 6, strictValidation: true },
  );

/**
 * Work one Almanac shift: assemble the system prompt from house rules + the
 * desk's prompt.md + recent memory (so it never repeats an "on this day" fact),
 * run a bounded tool loop, and — only if the model files — publish the post,
 * snapshot memory, and record the covered fact.
 *
 * Returns the filed `Edition`, or `null` on a slow day (nothing committed).
 *
 * `run` is injectable so tests can drive the loop deterministically without
 * live Workers AI; production uses `defaultRunner`.
 */
export async function runEdition(
  agent: Desk,
  run: ToolRunner = defaultRunner,
): Promise<Edition | null> {
  const seed = agent.seed();
  if (!seed) throw new Error(`No seed for desk "${agent.name}"`);
  const loc = seed.config.location;
  if (!loc) throw new Error(`Desk "${agent.name}" has no location to work a forecast`);

  const recent = await agent.recentCovered(20);
  const today = new Date().toISOString().slice(0, 10);

  // The model fills this in by calling `file_edition`. We capture it here rather
  // than via the tool's return value (the loop only feeds strings back to the
  // model), then act on it after the loop settles.
  let filed: Edition | null = null;

  const system =
    `${seed.houseRules}\n\n---\n\n${seed.prompt}\n\n---\n` +
    `Today is ${today} (UTC). Location: ${loc.city} (${loc.lat},${loc.lon}).\n` +
    `Do NOT reuse any of these recent "on this day" facts: ${JSON.stringify(recent)}.\n` +
    `Use fetch_forecast for weather and fetch_url for an on-this-day source. ` +
    `If — and only if — you have a page worth a reader's two minutes, call file_edition. ` +
    `A slow day with nothing fresh is a valid outcome: then do not call file_edition.`;

  const tools: AiTextGenerationToolInputWithFunction[] = [
    {
      name: "fetch_forecast",
      description: "Today's forecast for the desk's location (Open-Meteo JSON).",
      parameters: { type: "object", properties: {}, required: [] },
      function: async () => fetchForecast(loc.lat, loc.lon),
    },
    {
      name: "fetch_url",
      description: "Fetch a URL's text (for an on-this-day source). Body is truncated.",
      parameters: {
        type: "object",
        properties: { url: { type: "string", description: "The URL to fetch." } },
        required: ["url"],
      },
      function: async (args) => fetchUrlText(String(args.url)),
    },
    {
      name: "file_edition",
      description: "Submit the finished edition to publish.",
      parameters: {
        type: "object",
        properties: {
          title: { type: "string" },
          summary: { type: "string" },
          body: { type: "string" },
          on_this_day: { type: "string" },
          quote: { type: "string" },
          slug: { type: "string" },
          tags: { type: "array", items: { type: "string" } },
        },
        required: ["title", "summary", "body", "on_this_day", "quote", "slug"],
      },
      function: async (args) => {
        const e = args as unknown as Edition;
        // Duplicate guard: reject so the model picks a different fact and retries.
        if (await agent.hasCovered(e.on_this_day)) {
          return "REJECTED — already covered, pick another.";
        }
        filed = { ...e, tags: Array.isArray(e.tags) ? e.tags : [] };
        return "ok — edition accepted for publishing.";
      },
    },
  ];

  await run({
    ai: agent.ai,
    model: agent.model,
    messages: [
      { role: "system", content: system },
      { role: "user", content: "Work today's Almanac shift." },
    ],
    tools,
  });

  if (!filed) return null;

  const e: Edition = filed;
  const date = new Date();
  const md = buildPost({
    author: seed.id,
    title: e.title,
    date,
    tags: e.tags ?? [],
    summary: e.summary,
    body: e.body,
  });
  await agent.publish(postPath(seed.id, date, e.slug), md, `${seed.id}: ${e.title}`);
  await agent.recordCovered({
    date: date.toISOString().slice(0, 10),
    slug: e.slug,
    on_this_day: e.on_this_day,
    quote: e.quote,
  });
  await agent.snapshotMemory();
  return e;
}
