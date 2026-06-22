import { slugify } from "./format";

/**
 * The Research Board — a shared, searchable, tag-organized store of work the
 * newsroom wants done. It lives in a single D1 database (`env.BOARD`) so every
 * desk reads and writes the SAME board: a desk surfaces follow-up questions, a
 * reader's "Ask Abby" question lands here, and idle desks "graze" the board for
 * the top open lead they're suited to. (Durable Object SQLite is per-DO and
 * can't be shared — D1 is the cross-desk surface.)
 */

/** What a lead is: an open question, a story lead, a broad topic, or a note. */
export type LeadKind = "question" | "lead" | "topic" | "note";

/** How urgently a lead wants picking up. Grazing orders by this. */
export type Priority = "normal" | "high" | "urgent";

/** A lead's lifecycle: open → claimed (a desk is on it) → done (filed). */
export type LeadStatus = "open" | "claimed" | "done";

/** One row of the board. `tags` is stored as a space/comma-joined string in D1
 *  but surfaced here as a parsed string[]. */
export interface Lead {
  id: string;
  kind: LeadKind;
  title: string;
  detail: string | null;
  tags: string[];
  priority: Priority;
  status: LeadStatus;
  created_by: string | null;
  created_at: number;
  claimed_by: string | null;
  claimed_at: number | null;
  post_url: string | null;
  completed_at: number | null;
}

/** Numeric rank for priority ordering (urgent picked first). */
const PRIORITY_RANK: Record<Priority, number> = { normal: 0, high: 1, urgent: 2 };

/** A row as it comes back from D1 (tags is the raw joined string). */
interface LeadRow {
  id: string;
  kind: string;
  title: string;
  detail: string | null;
  tags: string | null;
  priority: string;
  status: string;
  created_by: string | null;
  created_at: number;
  claimed_by: string | null;
  claimed_at: number | null;
  post_url: string | null;
  completed_at: number | null;
}

/** Split a stored tag string ("weather history") back into a clean string[]. */
function parseTags(raw: string | null): string[] {
  if (!raw) return [];
  return raw
    .split(/[,\s]+/)
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
}

/** Join a tag array into the canonical stored form (lowercased, space-joined). */
function joinTags(tags: string[] | undefined): string {
  if (!tags || tags.length === 0) return "";
  return [...new Set(tags.map((t) => t.trim().toLowerCase()).filter(Boolean))].join(" ");
}

/** Hydrate a D1 row into a typed Lead. */
function toLead(r: LeadRow): Lead {
  return {
    id: r.id,
    kind: r.kind as LeadKind,
    title: r.title,
    detail: r.detail,
    tags: parseTags(r.tags),
    priority: (r.priority as Priority) ?? "normal",
    status: (r.status as LeadStatus) ?? "open",
    created_by: r.created_by,
    created_at: r.created_at,
    claimed_by: r.claimed_by,
    claimed_at: r.claimed_at,
    post_url: r.post_url,
    completed_at: r.completed_at,
  };
}

/**
 * Create the board table if it doesn't exist. Called first by every public
 * function so the board is self-bootstrapping (no separate migration step in
 * tests, and a fresh D1 just works). Idempotent.
 */
export async function ensureSchema(db: D1Database): Promise<void> {
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS leads (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        detail TEXT,
        tags TEXT,
        priority TEXT NOT NULL DEFAULT 'normal',
        status TEXT NOT NULL DEFAULT 'open',
        created_by TEXT,
        created_at INTEGER NOT NULL,
        claimed_by TEXT,
        claimed_at INTEGER,
        post_url TEXT,
        completed_at INTEGER
      )`,
    )
    .run();
}

export interface AddLeadInput {
  kind: LeadKind;
  title: string;
  detail?: string;
  tags?: string[];
  priority?: Priority;
  created_by?: string;
}

/** Make a stable-ish, readable id from a title plus a short random suffix so two
 *  similarly-titled leads don't collide. */
function makeId(title: string): string {
  const base = slugify(title).slice(0, 48) || "lead";
  const suffix = Math.random().toString(36).slice(2, 8);
  return `${base}-${suffix}`;
}

/**
 * Add a lead to the board. DEDUPE: if an OPEN lead with the same (lowercased,
 * trimmed) title already exists, we skip the insert and return that existing
 * lead — so the same follow-up surfacing twice doesn't pile up duplicates.
 * Returns the lead (new or pre-existing).
 */
export async function addLead(db: D1Database, input: AddLeadInput): Promise<Lead> {
  await ensureSchema(db);

  const titleKey = input.title.trim().toLowerCase();
  const existing = await db
    .prepare(`SELECT * FROM leads WHERE status = 'open' AND lower(trim(title)) = ? LIMIT 1`)
    .bind(titleKey)
    .first<LeadRow>();
  if (existing) return toLead(existing);

  const id = makeId(input.title);
  const priority: Priority = input.priority ?? "normal";
  const created_at = Date.now();
  await db
    .prepare(
      `INSERT INTO leads (id, kind, title, detail, tags, priority, status, created_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
    )
    .bind(
      id,
      input.kind,
      input.title.trim(),
      input.detail ?? null,
      joinTags(input.tags),
      priority,
      input.created_by ?? null,
      created_at,
    )
    .run();

  const row = await db.prepare(`SELECT * FROM leads WHERE id = ?`).bind(id).first<LeadRow>();
  // row is non-null right after a successful insert.
  return toLead(row!);
}

export interface SearchLeadsInput {
  query?: string;
  kind?: LeadKind;
  tags?: string[]; // any-of: a lead matches if it carries ANY of these
  status?: LeadStatus;
  priority?: Priority;
  limit?: number;
}

/** A SQL ORDER BY fragment that ranks rows urgent → high → normal, then oldest
 *  first (so the longest-waiting lead of a priority is picked first). */
const ORDER_BY =
  `ORDER BY CASE priority WHEN 'urgent' THEN 2 WHEN 'high' THEN 1 ELSE 0 END DESC, created_at ASC`;

/**
 * Search the board. `query` does a LIKE across title/detail/tags; kind/status/
 * priority are exact filters; `tags` is an ANY-OF LIKE match. Results come back
 * highest-priority first, then oldest-first within a priority.
 */
export async function searchLeads(db: D1Database, input: SearchLeadsInput = {}): Promise<Lead[]> {
  await ensureSchema(db);

  const where: string[] = [];
  const binds: unknown[] = [];

  if (input.query) {
    const like = `%${input.query.toLowerCase()}%`;
    where.push(`(lower(title) LIKE ? OR lower(ifnull(detail,'')) LIKE ? OR lower(ifnull(tags,'')) LIKE ?)`);
    binds.push(like, like, like);
  }
  if (input.kind) {
    where.push(`kind = ?`);
    binds.push(input.kind);
  }
  if (input.status) {
    where.push(`status = ?`);
    binds.push(input.status);
  }
  if (input.priority) {
    where.push(`priority = ?`);
    binds.push(input.priority);
  }
  const tags = (input.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean);
  if (tags.length > 0) {
    const ors = tags.map(() => `lower(ifnull(tags,'')) LIKE ?`);
    where.push(`(${ors.join(" OR ")})`);
    for (const t of tags) binds.push(`%${t}%`);
  }

  const limit = input.limit ?? 20;
  const sql =
    `SELECT * FROM leads` +
    (where.length ? ` WHERE ${where.join(" AND ")}` : ``) +
    ` ${ORDER_BY} LIMIT ?`;
  binds.push(limit);

  const res = await db.prepare(sql).bind(...binds).all<LeadRow>();
  return (res.results ?? []).map(toLead);
}

/**
 * Claim an OPEN lead for a desk. The WHERE guards on status='open' so two desks
 * racing to claim the same lead can't both win — only the first UPDATE matches.
 * Returns the claimed lead, or null if it was already taken / gone.
 */
export async function claimLead(db: D1Database, id: string, by: string): Promise<Lead | null> {
  await ensureSchema(db);
  const res = await db
    .prepare(
      `UPDATE leads SET status = 'claimed', claimed_by = ?, claimed_at = ?
       WHERE id = ? AND status = 'open'`,
    )
    .bind(by, Date.now(), id)
    .run();
  // D1 reports changed rows; 0 means someone else claimed it first.
  if (!res.meta || res.meta.changes === 0) return null;
  const row = await db.prepare(`SELECT * FROM leads WHERE id = ?`).bind(id).first<LeadRow>();
  return row ? toLead(row) : null;
}

/** Mark a lead done and link the post that satisfied it. */
export async function completeLead(db: D1Database, id: string, postUrl: string): Promise<void> {
  await ensureSchema(db);
  await db
    .prepare(`UPDATE leads SET status = 'done', post_url = ?, completed_at = ? WHERE id = ?`)
    .bind(postUrl, Date.now(), id)
    .run();
}

/** Release a CLAIMED lead back to OPEN — e.g. a graze that claimed a lead but the
 *  reporter never filed. Without this the lead would sit stuck as 'claimed' and
 *  never be grazed again. */
export async function releaseLead(db: D1Database, id: string): Promise<void> {
  await ensureSchema(db);
  await db
    .prepare(
      `UPDATE leads SET status = 'open', claimed_by = NULL, claimed_at = NULL
       WHERE id = ? AND status = 'claimed'`,
    )
    .bind(id)
    .run();
}

export interface TopOpenLeadInput {
  tags?: string[]; // any-of; omit to match any tags
  kinds?: LeadKind[]; // restrict to these kinds; omit for any kind
  limit?: number; // how many candidates to scan (default 20)
}

/**
 * The single highest-priority OPEN lead matching the filters — what grazing uses
 * to decide what an idle desk should write next. Returns null if nothing open
 * matches. (Urgent leads sort first; a future Cloudflare Queue could process
 * urgent leads the instant they're added — frequent grazing crons approximate
 * that immediacy for now.)
 */
export async function topOpenLead(
  db: D1Database,
  input: TopOpenLeadInput = {},
): Promise<Lead | null> {
  await ensureSchema(db);
  const candidates = await searchLeads(db, {
    status: "open",
    tags: input.tags,
    limit: input.limit ?? 20,
  });
  const kinds = input.kinds;
  const match = kinds && kinds.length > 0 ? candidates.filter((l) => kinds.includes(l.kind)) : candidates;
  // searchLeads already orders by priority desc then created_at asc, so the
  // first surviving candidate is the top one.
  return match[0] ?? null;
}

/** Exposed for callers that want the rank (e.g. ordering in-memory). */
export function priorityRank(p: Priority): number {
  return PRIORITY_RANK[p] ?? 0;
}
