import { Agent } from "agents";
import seeds from "./seeds.generated.json";
import { MEMORY_DDL, coveredKey, serializeMemory, type MemorySnapshot } from "./memory";
import { commitFile } from "./github";
import { runEdition, type ReporterRun, type EditorRun, type Edition } from "./almanac";

/** Persisted, client-syncable agent state. The durable memory tables (covered,
 *  ideas, likes, dislikes) live in SQLite via `this.sql`; this small state blob
 *  just tracks lifecycle flags + a cached display name. */
export interface DeskState {
  seeded: boolean;
  name: string | null;
  lastEdition: string | null;
}

export interface DeskLocation {
  city: string;
  lat: number;
  lon: number;
  timezone: string;
}

export interface Seed {
  id: string;
  prompt: string;
  houseRules: string;
  config: {
    name: string;
    beat: string;
    location?: DeskLocation;
    sources?: unknown;
  };
}

const SEEDS = seeds as Record<string, Seed>;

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

  /** The Workers AI binding. Public so the beat (`almanac.ts`) can run its tool
   *  loop without reaching into the DO's protected `env`. */
  get ai(): Ai {
    return this.env.AI;
  }

  /** The model the reporter researches with (accuracy-focused, drives tools). */
  get reporterModel(): string {
    return this.env.REPORTER_MODEL;
  }

  /** The model the editor writes with (voice-focused, no tools). */
  get editorModel(): string {
    return this.env.EDITOR_MODEL;
  }

  /** The most-recent "on this day" facts (newest first) — fed to the prompt so
   *  the desk avoids repeating itself. */
  async recentCovered(limit: number): Promise<string[]> {
    const rows = this
      .sql<{ on_this_day: string }>`SELECT on_this_day FROM covered ORDER BY ts DESC LIMIT ${limit}`;
    return rows.map((r) => r.on_this_day);
  }

  /**
   * Work today's shift: run the beat's tool loop and, if it files, the edition
   * is already published + recorded by `runEdition`. Either way, update the
   * cached lastEdition and report whether anything was filed.
   *
   * The reporter/editor runners are injectable for deterministic testing;
   * production uses the default Workers AI runners.
   */
  async tick(
    reporterRun?: ReporterRun,
    editorRun?: EditorRun,
  ): Promise<{ filed: boolean; title?: string }> {
    const edition: Edition | null = await runEdition(this, reporterRun, editorRun);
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
      serializeMemory(snap),
      `${this.name}: memory snapshot`,
    );
  }
}
