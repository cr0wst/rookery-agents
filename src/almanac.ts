import { runWithTools } from "@cloudflare/ai-utils";
import type { Desk } from "./desk";
import { buildPost, postPath } from "./format";

/** A finished edition assembled from a verified brief + the editor's draft. */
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
 * Phase 1 output. The reporter (an accuracy-focused model) drives tools to
 * gather REAL facts and hands the editor this small, verified packet. The
 * `source_url` is guaranteed to be a URL the reporter actually fetched (the
 * `submit_brief` tool rejects invented URLs).
 */
export interface Brief {
  forecast: string; // short factual summary, e.g. "high 71°F, low 63°F, 79% rain"
  on_this_day: string; // the verified historical fact
  source_url: string; // a URL the reporter ACTUALLY fetched successfully (validated)
  quote?: string; // optional; only if the reporter is confident it's real
}

/** The editor's structured draft, before tags/assembly happen in code. */
export interface EditorDraft {
  title: string;
  summary: string;
  body: string;
  slug: string;
}

/**
 * The shape `researchPhase` needs from a tool loop. The real implementation is
 * `defaultReporterRun` (wraps `runWithTools` against Workers AI). Tests inject a
 * deterministic fake that drives the supplied tools directly — no live AI.
 *
 * `ai` is the `env.AI` binding and `model` the model id; both are typed loosely
 * (`unknown`/`string`) so the global runtime `Ai` type and the `Ai` type bundled
 * inside `@cloudflare/ai-utils` don't clash here — `defaultReporterRun` casts at
 * the `runWithTools` boundary.
 */
export type ReporterRun = (args: {
  ai: unknown;
  model: string;
  messages: RoleScopedChatInput[];
  tools: AiTextGenerationToolInputWithFunction[];
}) => Promise<unknown>;

/**
 * The shape `editPhase` needs from a single (tool-free) text generation. The
 * real implementation is `defaultEditorRun` (wraps `env.AI.run`). Tests inject a
 * fake that returns a canned JSON string. Returns the raw model text, which the
 * caller parses into an `EditorDraft`.
 */
export type EditorRun = (args: {
  ai: unknown;
  model: string;
  messages: RoleScopedChatInput[];
}) => Promise<string>;

/**
 * The library's tool shape: the inner `function` object (name/description/
 * parameters) plus an executable `function(args) => Promise<string>`. We mirror
 * the `@cloudflare/ai-utils` `AiTextGenerationToolInputWithFunction` type here
 * (without importing it) so `defaultReporterRun` and the fake runner agree.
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
    `&daily=${FORECAST_FIELDS}&temperature_unit=fahrenheit&wind_speed_unit=mph&timezone=auto`;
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

/** The default reporter runner: a real Workers AI tool-calling loop, bounded. */
export const defaultReporterRun: ReporterRun = ({ ai, model, messages, tools }) =>
  runWithTools(
    // The runtime `Ai` binding and ai-utils' bundled `Ai`/model types are
    // structurally identical but nominally distinct across the two copies of
    // @cloudflare/workers-types; cast at this single boundary.
    ai as Parameters<typeof runWithTools>[0],
    model as Parameters<typeof runWithTools>[1],
    { messages, tools: tools as Parameters<typeof runWithTools>[2]["tools"] },
    { maxRecursiveToolRuns: 6, strictValidation: true },
  );

/** The default editor runner: a single, tool-free `env.AI.run` text generation. */
export const defaultEditorRun: EditorRun = async ({ ai, model, messages }) => {
  // Cast at the boundary: `model` is a runtime string (not a literal key of
  // `AiModels`), so route through the unknown-model `run(string, ...)` overload;
  // `ai` is loosely typed here as `unknown`.
  const binding = ai as Ai;
  const res = (await binding.run(model, { messages } as Record<string, unknown>)) as {
    response?: string;
  };
  return typeof res?.response === "string" ? res.response : "";
};

/**
 * Phase 1 — research. The reporter (accuracy-focused model) drives
 * fetch_forecast + fetch_url to gather real facts, then submits a `Brief` via
 * `submit_brief`. The tool VALIDATES that `source_url` is one the reporter
 * actually fetched successfully, so an invented URL is rejected and the model
 * retries. Returns the captured `Brief`, or `null` if the reporter never
 * submitted a valid brief (a slow day / unreachable sources).
 */
export async function researchPhase(
  agent: Desk,
  run: ReporterRun = defaultReporterRun,
): Promise<Brief | null> {
  const seed = agent.seed();
  if (!seed) throw new Error(`No seed for desk "${agent.name}"`);
  const loc = seed.config.location;
  if (!loc) throw new Error(`Desk "${agent.name}" has no location to work a forecast`);

  const recent = await agent.recentCovered(20);
  const today = new Date().toISOString().slice(0, 10);

  // URLs the reporter fetched *successfully* (not SSRF/ERROR rejections). The
  // submit_brief tool checks source_url against this set so the model can only
  // cite something it really read.
  const fetched = new Set<string>();

  // Captured here rather than via the tool's return value (the loop only feeds
  // strings back to the model); acted on after the loop settles.
  let brief: Brief | null = null;

  const system =
    `You are the reporter for The Almanac. Gather: (1) today's forecast for the ` +
    `desk's location via fetch_forecast; (2) ONE genuinely interesting, REAL ` +
    `"on this day" fact for today's date — fetch a real source with fetch_url and ` +
    `cite the exact URL you read; prefer the odd/surprising over the obvious. ` +
    `Do NOT reuse these recent facts: ${JSON.stringify(recent)}. ` +
    `Only submit_brief once you have a real source_url you fetched. Invent nothing.\n\n` +
    `Today is ${today} (UTC). Location: ${loc.city} (${loc.lat},${loc.lon}).`;

  const tools: AiTextGenerationToolInputWithFunction[] = [
    {
      name: "fetch_forecast",
      description: "Today's forecast for the desk's location (Open-Meteo JSON).",
      parameters: { type: "object", properties: {}, required: [] },
      function: async () => {
        console.log("[tool] fetch_forecast");
        return fetchForecast(loc.lat, loc.lon);
      },
    },
    {
      name: "fetch_url",
      description:
        "Fetch a URL's text (for an on-this-day source). Body is truncated. " +
        "Only a URL you fetched successfully here can be cited in submit_brief.",
      parameters: {
        type: "object",
        properties: { url: { type: "string", description: "The https URL to fetch." } },
        required: ["url"],
      },
      function: async (args) => {
        const url = String(args.url);
        console.log(`[tool] fetch_url ${url}`);
        const text = await fetchUrlText(url);
        // Record only successful fetches; ERROR/SSRF rejections must not count
        // as a citable source.
        if (!text.startsWith("ERROR fetching ")) fetched.add(url);
        return text;
      },
    },
    {
      name: "submit_brief",
      description:
        "Submit the verified facts for the editor. source_url MUST be a URL you " +
        "fetched successfully with fetch_url.",
      parameters: {
        type: "object",
        properties: {
          forecast: { type: "string", description: "Short factual forecast summary." },
          on_this_day: { type: "string", description: "The verified historical fact." },
          source_url: { type: "string", description: "A URL you fetched with fetch_url." },
          quote: { type: "string", description: "Optional; only if you're sure it's real." },
        },
        required: ["forecast", "on_this_day", "source_url"],
      },
      function: async (args) => {
        const source_url = String(args.source_url ?? "");
        console.log(`[tool] submit_brief: ${args.on_this_day} / ${source_url}`);
        if (!fetched.has(source_url)) {
          return "REJECTED — cite a source you actually fetched with fetch_url, not an invented URL.";
        }
        brief = {
          forecast: String(args.forecast ?? ""),
          on_this_day: String(args.on_this_day ?? ""),
          source_url,
          quote: args.quote != null ? String(args.quote) : undefined,
        };
        return "ok — brief accepted.";
      },
    },
  ];

  await run({
    ai: agent.ai,
    model: agent.reporterModel,
    messages: [
      { role: "system", content: system },
      { role: "user", content: "Research today's Almanac brief." },
    ],
    tools,
  });

  console.log(`[researchPhase] reporter loop finished; brief=${!!brief}`);
  return brief;
}

/** Extract the first balanced `{...}` JSON object from possibly-wrapped text. */
function extractJsonObject(text: string): string | null {
  const start = text.indexOf("{");
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === "\\") esc = true;
      else if (c === '"') inStr = false;
    } else if (c === '"') inStr = true;
    else if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * Phase 2 — edit. A single tool-free generation in Dewey Skylark's voice,
 * constrained to ONLY the verified brief. Returns the parsed draft, or `null`
 * if the model's output can't be parsed into the expected JSON shape.
 */
export async function editPhase(
  agent: Desk,
  brief: Brief,
  run: EditorRun = defaultEditorRun,
): Promise<EditorDraft | null> {
  const seed = agent.seed();
  if (!seed) throw new Error(`No seed for desk "${agent.name}"`);

  const system =
    `${seed.houseRules}\n\n---\n\n${seed.prompt}\n\n---\n\n` +
    `VERIFIED BRIEF (the reporter gathered and checked these — they are the only ` +
    `facts you may use):\n` +
    `- Forecast: ${brief.forecast}\n` +
    `- On this day: ${brief.on_this_day}\n` +
    `- History source: ${brief.source_url}\n` +
    (brief.quote ? `- Quote (verified real): ${brief.quote}\n` : "") +
    `\nWrite today's Almanac using ONLY these verified facts; invent no facts, ` +
    `quotes, dates, or sources. End the body with a **Sources** list containing ` +
    `Open-Meteo (https://open-meteo.com) for the forecast and the provided ` +
    `source_url for the history. Respond with ONLY a JSON object: ` +
    `{"title":..., "summary":..., "body":..., "slug":...} — a characterful title ` +
    `(not "The Almanac: <date>"), slug lowercase words not starting with ` +
    `"the-almanac".`;

  const raw = await run({
    ai: agent.ai,
    model: agent.editorModel,
    messages: [
      { role: "system", content: system },
      { role: "user", content: "Write today's Almanac from the verified brief." },
    ],
  });

  const json = extractJsonObject(raw);
  if (!json) {
    console.log("[editPhase] no JSON object found in editor output");
    return null;
  }
  let parsed: Partial<EditorDraft>;
  try {
    parsed = JSON.parse(json) as Partial<EditorDraft>;
  } catch {
    console.log("[editPhase] editor JSON failed to parse");
    return null;
  }
  if (
    typeof parsed.title !== "string" ||
    typeof parsed.summary !== "string" ||
    typeof parsed.body !== "string" ||
    typeof parsed.slug !== "string"
  ) {
    console.log("[editPhase] editor JSON missing required fields");
    return null;
  }
  return { title: parsed.title, summary: parsed.summary, body: parsed.body, slug: parsed.slug };
}

/**
 * Work one Almanac shift as a two-phase pipeline: the reporter researches a
 * verified `Brief`, then the editor writes it up in Dewey Skylark's voice.
 * Tags are set in CODE (not trusted to the model). Only if both phases succeed
 * do we publish the post, snapshot memory, and record the covered fact.
 *
 * Returns the filed `Edition`, or `null` if either phase stands down (nothing
 * committed). Both runners are injectable so tests drive the pipeline
 * deterministically without live Workers AI.
 */
export async function runEdition(
  agent: Desk,
  reporterRun: ReporterRun = defaultReporterRun,
  editorRun: EditorRun = defaultEditorRun,
): Promise<Edition | null> {
  const seed = agent.seed();
  if (!seed) throw new Error(`No seed for desk "${agent.name}"`);

  const brief = await researchPhase(agent, reporterRun);
  if (!brief) {
    console.log(`[runEdition] reporter stood down; filed=false`);
    return null;
  }

  const draft = await editPhase(agent, brief, editorRun);
  if (!draft) {
    console.log(`[runEdition] editor produced no usable draft; filed=false`);
    return null;
  }

  // Tags are set in CODE — never trust the model. Dedupe.
  const tags = [...new Set([seed.id, "weather", "history"])];

  const e: Edition = {
    title: draft.title,
    summary: draft.summary,
    body: draft.body,
    slug: draft.slug,
    on_this_day: brief.on_this_day,
    quote: brief.quote ?? "",
    tags,
  };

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
    on_this_day: brief.on_this_day,
    quote: brief.quote ?? "",
  });
  await agent.snapshotMemory();
  console.log(`[runEdition] filed="${e.title}"; filed=true`);
  return e;
}
