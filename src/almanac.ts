import { generateText, jsonSchema, stepCountIs, tool } from "ai";
import type { LanguageModel } from "ai";
import type { Desk } from "./desk";
import { buildPost, postPath, zonedDay } from "./format";
import { computeCost, type Usage } from "./cost";
import { addLead } from "./board";

/** A finished edition ready to file. Generic across desks (the almanac, the wire,
 *  …) — the post the reader sees. Beat-specific provenance (an almanac's verified
 *  on-this-day fact, etc.) is recorded to memory separately, not carried here. */
export interface Edition {
  title: string;
  summary: string;
  body: string;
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
  follow_ups?: string[]; // optional genuine follow-up questions/topics for the board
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
 * `defaultReporterRun` (an `ai` SDK `generateText` multi-step loop against the
 * reporter's model). Tests inject a deterministic fake that drives the supplied
 * tools directly — no live AI.
 *
 * `model` is a configured `ai` SDK `LanguageModel` (built by `Desk.model`, which
 * routes through the Cloudflare AI Gateway). `system` and `prompt` are passed
 * straight to `generateText`.
 */
export type ReporterRun = (args: {
  model: LanguageModel;
  system: string;
  prompt: string;
  tools: ReporterTool[];
  /** Optional usage sink. `defaultReporterRun` reports the loop's cumulative
   *  token usage here; fakes that ignore it simply yield no usage. */
  onUsage?: (u: { inputTokens: number; outputTokens: number }) => void;
}) => Promise<unknown>;

/**
 * The shape `editPhase` needs from a single (tool-free) text generation. The
 * real implementation is `defaultEditorRun` (an `ai` SDK `generateText` call).
 * Tests inject a fake that returns a canned JSON string. Returns the raw model
 * text, which the caller parses into an `EditorDraft`.
 */
export type EditorRun = (args: {
  model: LanguageModel;
  system: string;
  prompt: string;
  /** Optional usage sink — see `ReporterRun.onUsage`. */
  onUsage?: (u: { inputTokens: number; outputTokens: number }) => void;
}) => Promise<string>;

/**
 * Our tool shape: name/description + a JSON-Schema `parameters` object, plus an
 * executable `function(args) => Promise<string>`. `defaultReporterRun` adapts
 * these to `ai` SDK tools (`jsonSchema(parameters)` + `execute`), while the test
 * fakes call `function` directly — so both agree on one definition.
 */
export interface ReporterTool {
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

/** The default reporter runner: a bounded `ai` SDK tool-calling loop. The tools
 *  carry their own executors, so the SDK calls them and feeds results back until
 *  the model stops or the step cap is hit (a slow day where it never submits). */
export const defaultReporterRun: ReporterRun = async (args) => {
  const { model, system, prompt, tools } = args;
  const sdkTools = Object.fromEntries(
    tools.map((t) => [
      t.name,
      tool({
        description: t.description,
        // `parameters` is a hand-written JSON Schema; our loose `type: string`
        // fields don't match JSONSchema7's literal type names, so cast here.
        inputSchema: jsonSchema(t.parameters as Parameters<typeof jsonSchema>[0]),
        execute: (args) => t.function(args as Record<string, unknown>),
      }),
    ]),
  );
  // `.usage` here is cumulative across the multi-step tool loop. The step cap
  // bounds a slow day; generous enough to gather + submit without over-exploring.
  const res = await generateText({ model, system, prompt, tools: sdkTools, stopWhen: stepCountIs(14) });
  args.onUsage?.({ inputTokens: res.usage.inputTokens ?? 0, outputTokens: res.usage.outputTokens ?? 0 });
};

/** The default editor runner: a single, tool-free `generateText`. Returns the
 *  raw text, which `editPhase` parses into an `EditorDraft`. */
export const defaultEditorRun: EditorRun = async (args) => {
  const { model, system, prompt } = args;
  const res = await generateText({ model, system, prompt });
  args.onUsage?.({ inputTokens: res.usage.inputTokens ?? 0, outputTokens: res.usage.outputTokens ?? 0 });
  return res.text;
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
  onUsage?: (u: { inputTokens: number; outputTokens: number }) => void,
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
    `Prefer en.wikipedia.org/wiki/<Month>_<Day> (e.g. en.wikipedia.org/wiki/June_22). ` +
    `Fetch at MOST 2 sources — the moment one fetch_url succeeds and gives you a real ` +
    `fact, call submit_brief immediately; do NOT keep searching for more. ` +
    `Do NOT reuse these recent facts: ${JSON.stringify(recent)}. ` +
    `Only submit_brief once you have a real source_url you fetched. Invent nothing. ` +
    `In submit_brief also include 2+ genuine follow-up questions or research topics ` +
    `this day's facts raise, for the newsroom's board.\n\n` +
    `Today is ${today} (UTC). Location: ${loc.city} (${loc.lat},${loc.lon}).`;

  const tools: ReporterTool[] = [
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
        const text = await fetchUrlText(url);
        // Record only successful fetches; ERROR/SSRF rejections must not count
        // as a citable source.
        const ok = !text.startsWith("ERROR fetching ");
        if (ok) fetched.add(url);
        console.log(`[tool] fetch_url ${url} -> ${ok ? `${text.length} chars` : text.slice(0, 80)}`);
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
          follow_ups: {
            type: "array",
            description:
              "2+ genuine follow-up questions or research topics this piece raises, for the board.",
            items: { type: "string" },
          },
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
          follow_ups: Array.isArray(args.follow_ups)
            ? args.follow_ups.map((f) => String(f)).filter(Boolean)
            : undefined,
        };
        return "ok — brief accepted.";
      },
    },
  ];

  await run({
    model: agent.model(agent.reporterModel),
    system,
    prompt: "Research today's Almanac brief.",
    tools,
    onUsage,
  });

  console.log(`[researchPhase] reporter loop finished; brief=${!!brief}`);
  return brief;
}

/**
 * Fence a blog context block for splicing into a system prompt, under a clear
 * heading and BEFORE the "now write" instruction. Empty context → "" (fail-open:
 * inject nothing). Shared by every beat so the seam reads the same everywhere.
 */
export function blogBlock(context: string): string {
  if (!context) return "";
  return `What the Rookery's been saying lately (weigh it):\n${context}\n\n---\n\n`;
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
  onUsage?: (u: { inputTokens: number; outputTokens: number }) => void,
): Promise<EditorDraft | null> {
  const seed = agent.seed();
  if (!seed) throw new Error(`No seed for desk "${agent.name}"`);

  const blog = await agent.blogContext();

  const system =
    `${seed.houseRules}\n\n---\n\n${seed.prompt}\n\n---\n\n` +
    blogBlock(blog) +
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
    `"the-almanac". The "body" field must be the article body in Markdown ONLY: ` +
    `do NOT include a YAML frontmatter block (no "---" fences), do NOT repeat the ` +
    `title as an H1, and do NOT include title/date/author/tags/summary lines — ` +
    `those live in the separate fields.`;

  const raw = await run({
    model: agent.model(agent.editorModel),
    system,
    prompt: "Write today's Almanac from the verified brief.",
    onUsage,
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

  // Token usage per model pass, tagged with the desk's model ids (the runner
  // only sees a LanguageModel object). Empty under fake runners → no cost block.
  const usages: Usage[] = [];

  const brief = await researchPhase(agent, reporterRun, (u) =>
    usages.push({ model: agent.reporterModel, ...u }),
  );
  if (!brief) {
    console.log(`[runEdition] reporter stood down; filed=false`);
    return null;
  }

  const draft = await editPhase(agent, brief, editorRun, (u) =>
    usages.push({ model: agent.editorModel, ...u }),
  );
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
    tags,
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
  await agent.recordCovered({
    date: zonedDay(date, tz),
    slug: e.slug,
    on_this_day: brief.on_this_day,
    quote: brief.quote ?? "",
  });
  // Surface the reporter's follow-ups as open questions on the shared board.
  for (const text of brief.follow_ups ?? []) {
    await addLead(agent.board, {
      kind: "question",
      title: text,
      created_by: seed.config.name,
      priority: "normal",
    });
  }
  await agent.snapshotMemory();
  console.log(`[runEdition] filed="${e.title}"; filed=true`);
  return e;
}
