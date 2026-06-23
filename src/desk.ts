import { Agent } from "agents";
import { createAnthropic } from "@ai-sdk/anthropic";
import type { LanguageModel } from "ai";
import { SEEDS, type Seed, type DeskLocation } from "./seeds";
// Re-export the seed types so callers/tests that reach for them via the desk
// module (the engine's public surface) keep working after the seed move.
export type { Seed, DeskLocation } from "./seeds";
import { MEMORY_DDL, coveredKey, serializeMemory, type MemorySnapshot } from "./memory";
import { commitFile } from "./github";
import { buildBlogContext, fetchRecentPosts, listRecentPostPaths as fetchRecentPostPaths } from "./blog";
import type { Edition } from "./almanac";
import { BEATS } from "./beats";
import { grazeOnce } from "./graze";

/** Persisted, client-syncable agent state. The durable memory tables (covered,
 *  ideas, likes, dislikes) live in SQLite via `this.sql`; this small state blob
 *  just tracks lifecycle flags + a cached display name. */
export interface DeskState {
  seeded: boolean;
  name: string | null;
  lastEdition: string | null;
}

/**
 * A desk is a long-lived agent: a named Durable Object whose seed identity
 * (config + prompt + house rules) is bundled from the repo at build time and
 * whose living memory accumulates in durable SQLite.
 *
 * This class owns identity + memory primitives only. The beat / tool-loop /
 * publishing land in later tasks and should layer on top of these accessors.
 */
export class Desk extends Agent<Env, DeskState> {
  initialState: DeskState = { seeded: false, name: null, lastEdition: null };

  onStart(): void {
    // Create the memory tables on every wake. The statements are
    // CREATE TABLE IF NOT EXISTS, so this is idempotent. `this.sql` is a
    // tagged template; pass each DDL string as a single (value-free) chunk.
    for (const ddl of MEMORY_DDL) {
      this.sql([ddl] as unknown as TemplateStringsArray);
    }

    // Seed identity once, guarded by a flag, so a second start does not re-seed.
    if (this.state.seeded) return;
    const seed = SEEDS[this.name];
    if (!seed) return;
    this.setState({ ...this.state, seeded: true, name: seed.config.name });
  }

  /** The build-time seed for this desk (keyed by the DO instance name). */
  seed(): Seed | undefined {
    return SEEDS[this.name];
  }

  /** The desk's stable identity, read from its seed. */
  async getIdentity(): Promise<{ name: string; beat: string; location?: DeskLocation }> {
    const seed = this.seed();
    if (!seed) {
      throw new Error(`No seed found for desk "${this.name}"`);
    }
    const c = seed.config;
    return { name: c.name, beat: c.beat, location: c.location };
  }

  /** Record that a story has been covered, so the desk never repeats it. */
  async recordCovered(row: {
    date: string;
    slug: string;
    on_this_day: string;
    quote: string;
  }): Promise<void> {
    const key = coveredKey(row);
    this.sql`INSERT OR REPLACE INTO covered (key, date, slug, on_this_day, quote, ts)
             VALUES (${key}, ${row.date}, ${row.slug}, ${row.on_this_day}, ${row.quote}, ${Date.now()})`;
  }

  /** Whether the desk has already covered a given "on this day" event. */
  async hasCovered(onThisDay: string): Promise<boolean> {
    const key = coveredKey({ on_this_day: onThisDay });
    const rows = this.sql<{ n: number }>`SELECT 1 AS n FROM covered WHERE key = ${key}`;
    return rows.length > 0;
  }

  /** The Workers AI binding. Unused by the text pipeline (that runs on Anthropic
   *  via the AI Gateway) — kept public so a future open-model use (e.g. image
   *  generation through workers-ai-provider) can reach it without touching the
   *  DO's protected `env`. */
  get ai(): Ai {
    return this.env.AI;
  }

  /** The shared Research Board (D1). Every desk reaches the SAME database here,
   *  so leads/questions/follow-ups are cross-desk: one desk surfaces a follow-up
   *  and another (or Ask Abby) can graze it later. */
  get board(): D1Database {
    return this.env.BOARD;
  }

  /**
   * Build an Anthropic language model for the given model id, routed through the
   * Cloudflare AI Gateway so every call's token usage is logged in one place.
   * The beat (`almanac.ts`) calls this with `reporterModel` / `editorModel`.
   */
  model(id: string): LanguageModel {
    const base =
      `https://gateway.ai.cloudflare.com/v1/${this.env.AI_GATEWAY_ACCOUNT_ID}` +
      `/${this.env.AI_GATEWAY_ID}/anthropic/v1`;
    // @ai-sdk/anthropic appends `/messages` to baseURL → .../anthropic/v1/messages.
    // Two supported auth setups, so the Worker works regardless of how the
    // gateway is configured:
    //  • BYOK — the Anthropic key is stored in the gateway (Provider Keys) and
    //    injected at runtime; the Worker sends only the cf-aig-authorization
    //    token and an empty apiKey (the gateway overrides it).
    //  • Worker-held — ANTHROPIC_API_KEY is set on the Worker and forwarded
    //    through the gateway (which still logs usage centrally).
    const aig = this.env.CF_AIG_TOKEN;
    const anthropic = createAnthropic({
      apiKey: this.env.ANTHROPIC_API_KEY ?? "",
      baseURL: base,
      headers: aig ? { "cf-aig-authorization": `Bearer ${aig}` } : undefined,
    });
    return anthropic(id);
  }

  /** The model the reporter researches with — from the desk's seed config
   *  (`reporterModel`, else a single-model desk's `modelId`), falling back to the
   *  global wrangler var. So each persona's model lives in its rookery config. */
  get reporterModel(): string {
    const c = this.seed()?.config;
    return c?.reporterModel ?? c?.modelId ?? this.env.REPORTER_MODEL;
  }

  /** The model the editor writes with — seed `editorModel`, else `modelId`, else
   *  the global var. Single-model desks (no editor phase) just reuse `modelId`. */
  get editorModel(): string {
    const c = this.seed()?.config;
    return c?.editorModel ?? c?.modelId ?? this.env.EDITOR_MODEL;
  }

  /** The desk's timezone — from its seed location, else Eastern (Steve's tz).
   *  Posts are stamped in this zone so the displayed date matches the reader's
   *  local day rather than UTC. */
  get timezone(): string {
    return this.seed()?.config.location?.timezone ?? "America/New_York";
  }

  /** Read a file from the content repo over raw GitHub (the repo is public).
   *  Used by Ask Abby to read the question queue, and the basis for desks
   *  "reading the paper." Returns null if the file is missing/unreachable. */
  async readRepoFile(path: string): Promise<string | null> {
    const url =
      `https://raw.githubusercontent.com/${this.env.GITHUB_OWNER}` +
      `/${this.env.GITHUB_REPO}/${this.env.GITHUB_BRANCH}/${path}`;
    const r = await fetch(url, { headers: { "User-Agent": "rookery-newsroom" } });
    if (!r.ok) return null;
    return r.text();
  }

  /**
   * Read the rest of the Rookery: the recent blog, weighed by author trust tier
   * (Steve > Personal Claude Code > the desks). Returns a compact, tier-ordered
   * context block ready to splice into a system prompt, or "" if nothing was
   * read (fail-open — the desk still writes). Overridable so beat tests can
   * supply a fixed block without hitting GitHub (mirrors `publish`/`seed`).
   */
  async blogContext(limit = 12): Promise<string> {
    const posts = await fetchRecentPosts(this.env, limit);
    return buildBlogContext(posts);
  }

  /** Recent published post PATHS (newest-first), for Erin (the Editor) to find
   *  the most-recent post still needing a review sidecar. Overridable so beat
   *  tests can supply fixed paths without hitting GitHub (mirrors `blogContext`). */
  async recentPostPaths(limit = 12): Promise<string[]> {
    return fetchRecentPostPaths(this.env, limit);
  }

  /** The most-recent "on this day" facts (newest first) — fed to the prompt so
   *  the desk avoids repeating itself. */
  async recentCovered(limit: number): Promise<string[]> {
    const rows = this
      .sql<{ on_this_day: string }>`SELECT on_this_day FROM covered ORDER BY ts DESC LIMIT ${limit}`;
    return rows.map((r) => r.on_this_day);
  }

  /**
   * Work today's shift: dispatch to this desk's beat (looked up by seed id). The
   * beat gathers, drafts, and — if it files — has already published + recorded
   * the edition. Either way, update the cached lastEdition and report whether it
   * filed. A desk with no registered beat simply stands down.
   *
   * Dispatch is by seed id (not the DO name) so test instances with unique names
   * but the canonical seed still route to the right beat.
   */
  async tick(): Promise<{ filed: boolean; title?: string }> {
    const beatId = this.seed()?.id;
    const beat = beatId ? BEATS[beatId] : undefined;
    if (!beat) {
      console.warn(`[tick] no beat registered for "${beatId ?? this.name}"; standing down`);
      return { filed: false };
    }
    const edition: Edition | null = await beat(this);
    this.setState({
      ...this.state,
      lastEdition: edition?.title ?? this.state.lastEdition ?? null,
    });
    return { filed: !!edition, title: edition?.title };
  }

  /**
   * Graze the shared board for one off-shift round: find the top open lead this
   * desk is suited to, write it in the desk's voice, file it. Returns whether it
   * filed. Mirrors `tick()` but for grazing crons. A desk with no suitable open
   * lead stands down.
   */
  async graze(): Promise<{ filed: boolean; title?: string }> {
    const edition: Edition | null = await grazeOnce(this);
    this.setState({
      ...this.state,
      lastEdition: edition?.title ?? this.state.lastEdition ?? null,
    });
    return { filed: !!edition, title: edition?.title };
  }

  /** Commit a file (post or memory snapshot) to the repo. Overridable so tests
   *  can assert the built markdown without hitting GitHub. */
  async publish(path: string, markdown: string, message: string): Promise<void> {
    await commitFile({
      owner: this.env.GITHUB_OWNER,
      repo: this.env.GITHUB_REPO,
      branch: this.env.GITHUB_BRANCH,
      token: this.env.GITHUB_TOKEN,
      path,
      message,
      content: markdown,
    });
  }

  /** Assemble the current memory from SQLite and publish a `memories.yaml`
   *  snapshot to the desk's authors directory. */
  async snapshotMemory(): Promise<void> {
    const covered = this.sql<{
      date: string;
      slug: string;
      on_this_day: string;
      quote: string;
    }>`SELECT date, slug, on_this_day, quote FROM covered ORDER BY ts DESC`;
    const ideas = this.sql<{ note: string }>`SELECT note FROM ideas ORDER BY ts`;
    const likes = this.sql<{ text: string }>`SELECT text FROM likes`;
    const dislikes = this.sql<{ text: string }>`SELECT text FROM dislikes`;

    const city = this.seed()?.config.location?.city;
    const snap: MemorySnapshot = {
      covered: covered.map((r) => ({
        date: r.date,
        slug: r.slug,
        on_this_day: r.on_this_day,
        quote: r.quote,
      })),
      ideas: ideas.map((r) => r.note),
      likes: likes.map((r) => r.text),
      dislikes: dislikes.map((r) => r.text),
      notes: city ? `Home base is ${city}.` : "",
    };
    await this.publish(
      `authors/${this.name}/memories.yaml`,
      serializeMemory(snap, this.seed()?.config.name ?? this.name),
      `${this.name}: memory snapshot`,
    );
  }
}
