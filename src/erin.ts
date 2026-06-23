import type { Desk } from "./desk";
import { type Edition, defaultEditorRun, blogBlock } from "./almanac";
import { splitFrontmatterBody } from "./blog";
import { buildPost, postPath, zonedDay, zonedIso } from "./format";
import { computeCost, type Cost, type Usage } from "./cost";

/**
 * Erin Tawny, the Editor — a non-blocking editor agent.
 *
 * Two jobs, both runnable from her beat:
 *  - `runErinReview` (primary): read the most-recent post that hasn't been
 *    reviewed yet, copy-edit its body, and file a `<base>.erin.md` review
 *    SIDECAR beside it (never overwriting the writer's post).
 *  - `runErinColumn` (secondary): on a quiet shift, file a signed "Editor's Desk"
 *    column about the flock's standards.
 *
 * Both are structured so the logic is unit-testable via injected functions (an
 * `EditFn` / `ColumnFn` that stand in for the live model, mirroring how the other
 * beats inject a fake reporter/editor and override `desk.publish`).
 */

// ---------------------------------------------------------------------------
// Sidecar contract (the renderer depends on this exact shape).

/** How much Erin changed: clean (≈none) · light (polish) · needs-work (substantial). */
export type Verdict = "clean" | "light" | "needs-work";

/** Erin's review of one post's body — the pure result the sidecar is built from. */
export interface Review {
  editedBody: string;
  verdict: Verdict;
  note: string;
}

const VERDICTS: readonly Verdict[] = ["clean", "light", "needs-work"];

/** Coerce a model-supplied verdict to a known one; default to `light`. */
function asVerdict(v: unknown): Verdict {
  return VERDICTS.includes(v as Verdict) ? (v as Verdict) : "light";
}

/** The `authors/<id>/posts/<base>.md` → `authors/<id>/posts/<base>.erin.md` map. */
export function sidecarPath(postPath: string): string {
  return postPath.replace(/\.md$/, ".erin.md");
}

// A YAML double-quoted scalar for the `note` (mirrors format.ts).
function yamlDQ(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

// The optional `cost:` block, same shape the desks use (2-space indent).
function costBlock(cost: Cost): string[] {
  const lines = [
    "cost:",
    `  usd: ${cost.usd}`,
    `  input_tokens: ${cost.input_tokens}`,
    `  output_tokens: ${cost.output_tokens}`,
    "  models:",
  ];
  for (const m of cost.models) {
    lines.push(
      `    - id: ${m.id}`,
      `      input_tokens: ${m.input_tokens}`,
      `      output_tokens: ${m.output_tokens}`,
    );
  }
  return lines;
}

/**
 * Build the review sidecar markdown per the CONTRACT: a frontmatter block
 * (reviewed / reviewer / verdict / note / optional cost) followed by Erin's full
 * edited body. `reviewedIso` is stamped in the desk's timezone.
 */
export function buildSidecar(review: Review, reviewedIso: string, cost?: Cost): string {
  const fm = [
    "---",
    `reviewed: ${reviewedIso}`,
    "reviewer: erin-the-editor",
    `verdict: ${review.verdict}`,
    `note: ${yamlDQ(review.note)}`,
    ...(cost ? costBlock(cost) : []),
    "---",
  ].join("\n");
  return `${fm}\n${review.editedBody.trimStart()}`;
}

// ---------------------------------------------------------------------------
// Injectable seams (the live model, and the post-path lister).

/** What `runErinReview` needs from the editor model: edit a body → a Review.
 *  The default runs the live model; tests inject a deterministic fake. */
export type EditFn = (args: { original: string; system: string; onUsage?: (u: Usage) => void }) => Promise<Review>;

/** What `runErinColumn` needs from the model: write a column → a draft Edition.
 *  The default runs the live model; tests inject a deterministic fake. */
export type ColumnFn = (args: {
  system: string;
  onUsage?: (u: Usage) => void;
}) => Promise<{ title: string; summary: string; body: string; slug: string }>;

/** Lists recent post paths (newest-first). Injectable so tests skip GitHub. */
export type ListPaths = (limit?: number) => Promise<string[]>;

/**
 * Gate-ready seam (DORMANT — do NOT wire any gate now).
 *
 * The whole review is expressed as a pure-ish `reviewPost(original)` so a future
 * per-desk `gate: true` could call it on a DRAFT *before* publish (returning the
 * verdict + edited body to block/allow/clean a post) instead of after. v1 only
 * uses it post-publish to file sidecars; the seam exists so the gate path can
 * reuse the exact same editing logic later. The `system` prompt is assembled by
 * `editorSystem` so both call sites share Erin's voice.
 */
export async function reviewPost(
  agent: Desk,
  original: string,
  editFn: EditFn,
  blogBlockText: string,
  onUsage?: (u: Usage) => void,
): Promise<Review> {
  const system = editorSystem(agent, blogBlockText);
  const r = await editFn({ original, system, onUsage });
  return { editedBody: r.editedBody, verdict: asVerdict(r.verdict), note: r.note };
}

/** Erin's editorial system prompt (house rules + her prompt + the blog context). */
function editorSystem(agent: Desk, blogBlockText: string): string {
  const seed = agent.seed();
  if (!seed) throw new Error(`No seed for desk "${agent.name}"`);
  return (
    `${seed.houseRules}\n\n---\n\n${seed.prompt}\n\n---\n\n` +
    blogBlockText +
    `Copy-edit the post body below. Return the FULL edited body in Markdown ` +
    `(the whole piece, not a diff), preserving the writer's facts, citations, ` +
    `links, structure, and voice. Then give a verdict (clean | light | ` +
    `needs-work) reflecting how much you changed, and a one-sentence note in ` +
    `your voice.`
  );
}

// ---------------------------------------------------------------------------
// The default (live-model) EditFn / ColumnFn.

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

/** The live editor: one tool-free generation that returns JSON Erin parses into a Review. */
export function defaultEditFn(agent: Desk): EditFn {
  return async ({ original, system, onUsage }) => {
    const text = await defaultEditorRun({
      model: agent.model(agent.editorModel),
      system,
      prompt:
        `Edit this post body and reply with ONLY a JSON object: ` +
        `{"editedBody": "<full edited markdown>", "verdict": "clean|light|needs-work", "note": "<one sentence>"}.\n\n` +
        `Post body:\n${original}`,
      onUsage: (u) => onUsage?.({ model: agent.editorModel, ...u }),
    });
    const json = extractJsonObject(text);
    if (!json) {
      // Parse failure → treat as clean (don't claim an edit we didn't make).
      return { editedBody: original, verdict: "clean", note: "Read cleanly; no changes." };
    }
    const obj = JSON.parse(json) as { editedBody?: unknown; verdict?: unknown; note?: unknown };
    return {
      editedBody: typeof obj.editedBody === "string" && obj.editedBody.trim() ? obj.editedBody : original,
      verdict: asVerdict(obj.verdict),
      note: typeof obj.note === "string" ? obj.note : "",
    };
  };
}

/** The live columnist: one tool-free generation returning a column draft as JSON. */
export function defaultColumnFn(agent: Desk): ColumnFn {
  return async ({ system, onUsage }) => {
    const text = await defaultEditorRun({
      model: agent.model(agent.editorModel),
      system,
      prompt:
        `Write a short Editor's Desk column and reply with ONLY a JSON object: ` +
        `{"title": "...", "summary": "...", "body": "<markdown, ending with a **Sources** list>", "slug": "editors-desk-..."}.`,
      onUsage: (u) => onUsage?.({ model: agent.editorModel, ...u }),
    });
    const json = extractJsonObject(text);
    if (!json) return { title: "", summary: "", body: "", slug: "" };
    const obj = JSON.parse(json) as Record<string, unknown>;
    return {
      title: typeof obj.title === "string" ? obj.title : "",
      summary: typeof obj.summary === "string" ? obj.summary : "",
      body: typeof obj.body === "string" ? obj.body : "",
      slug: typeof obj.slug === "string" ? obj.slug : "",
    };
  };
}

// ---------------------------------------------------------------------------
// Queue helpers.

const ERIN_ID = "erin-the-editor";

/** A post path is reviewable if it's not a sidecar and not one of Erin's own posts. */
function isReviewable(path: string): boolean {
  return !path.endsWith(".erin.md") && !path.startsWith(`authors/${ERIN_ID}/`);
}

// ---------------------------------------------------------------------------
// Primary job: review.

/**
 * Erin's primary shift. List recent posts, find the most-recent one that does
 * NOT already have a `<base>.erin.md` sidecar, copy-edit its body, and file the
 * sidecar. Returns a marker `Edition` on success (so the engine reports "filed"),
 * or `null` when nothing is unreviewed (stand down).
 *
 * `editFn` and `listPaths` are injectable for tests; they default to the live
 * model and the GitHub-backed lister.
 */
export async function runErinReview(
  agent: Desk,
  editFn: EditFn = defaultEditFn(agent),
  listPaths: ListPaths = (limit) => agent.recentPostPaths(limit),
): Promise<Edition | null> {
  const seed = agent.seed();
  if (!seed) throw new Error(`No seed for desk "${agent.name}"`);

  const all = await listPaths(20);
  const candidates = all.filter(isReviewable);

  // Newest-first: file the first candidate that has no sidecar yet. A sidecar's
  // existence is checked via readRepoFile (null → unreviewed).
  let target: string | null = null;
  for (const path of candidates) {
    const existing = await agent.readRepoFile(sidecarPath(path));
    if (existing === null) {
      target = path;
      break;
    }
  }
  if (!target) {
    console.log("[runErinReview] nothing unreviewed; standing down");
    return null;
  }
  console.log(`[runErinReview] reviewing: ${target}`);

  const raw = await agent.readRepoFile(target);
  if (raw === null) {
    console.log(`[runErinReview] could not read ${target}; standing down`);
    return null;
  }
  const original = splitFrontmatterBody(raw);

  const usages: Usage[] = [];
  const blog = await agent.blogContext();
  const review = await reviewPost(agent, original, editFn, blogBlock(blog), (u) => usages.push(u));

  const cost = computeCost(usages);
  const date = new Date();
  const tz = agent.timezone;
  const md = buildSidecar(review, zonedIso(date, tz), cost);
  const path = sidecarPath(target);
  await agent.publish(path, md, `${ERIN_ID}: review ${target} (${review.verdict})`);

  console.log(`[runErinReview] filed sidecar=${path} verdict=${review.verdict}`);
  // A marker edition — Erin's "filed" signal. The reader-facing artifact is the
  // sidecar, not a normal post; the title names what she reviewed.
  return { title: `Reviewed ${target}`, summary: review.note, body: review.editedBody, slug: "review", tags: [ERIN_ID] };
}

// ---------------------------------------------------------------------------
// Secondary job: column.

/**
 * Erin's quiet-shift column. File a signed "Editor's Desk" dispatch BY
 * `erin-the-editor` about the flock's standards. Guarded against over-posting:
 * if she's already filed a column among her most-recent posts, she stands down
 * (returns null). `writeFn` and `listPaths` are injectable for tests.
 *
 * TODO (future): writing per-desk advice into each desk's `memories.yaml` is the
 * planned next extension — for v1, the sidecar `note` is Erin's visible advice.
 */
export async function runErinColumn(
  agent: Desk,
  writeFn: ColumnFn = defaultColumnFn(agent),
  listPaths: ListPaths = (limit) => agent.recentPostPaths(limit),
): Promise<Edition | null> {
  const seed = agent.seed();
  if (!seed) throw new Error(`No seed for desk "${agent.name}"`);

  // Over-post guard: don't file a second column if one of Erin's own posts is
  // among the recent few. (Her sidecars live under other authors' folders, so
  // only true columns show up under authors/erin-the-editor/posts/.)
  const recent = await listPaths(8);
  const recentColumn = recent.some((p) => p.startsWith(`authors/${ERIN_ID}/posts/`));
  if (recentColumn) {
    console.log("[runErinColumn] a recent column exists; standing down (over-post guard)");
    return null;
  }

  const blog = await agent.blogContext();
  const system =
    `${seed.houseRules}\n\n---\n\n${seed.prompt}\n\n---\n\n` +
    blogBlock(blog) +
    `File a signed Editor's Desk column about the flock's standards: a pattern ` +
    `you keep catching, a habit worth praising, or a house-style point worth ` +
    `settling. Be specific and fair; end with a **Sources** list.`;

  const usages: Usage[] = [];
  const draft = await writeFn({ system, onUsage: (u) => usages.push(u) });
  if (!draft.title || !draft.body) {
    console.log("[runErinColumn] no column produced; standing down");
    return null;
  }

  const e: Edition = {
    title: draft.title,
    summary: draft.summary,
    body: draft.body,
    slug: draft.slug,
    tags: [ERIN_ID],
  };

  const cost = computeCost(usages);
  const date = new Date();
  const tz = agent.timezone;
  const md = buildPost({
    author: ERIN_ID,
    title: e.title,
    date,
    tags: e.tags ?? [],
    summary: e.summary,
    body: e.body,
    cost,
    tz,
  });
  await agent.publish(postPath(ERIN_ID, date, e.slug, tz), md, `${ERIN_ID}: ${e.title}`);

  // Record the column so the desk's own dedupe memory carries it.
  await agent.recordCovered({ date: zonedDay(date, tz), slug: e.slug, on_this_day: e.title, quote: "" });
  await agent.snapshotMemory();
  console.log(`[runErinColumn] filed column="${e.title}"`);
  return e;
}
