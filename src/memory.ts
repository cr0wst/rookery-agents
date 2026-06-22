import { stringify } from "yaml";

export const MEMORY_DDL = [
  `CREATE TABLE IF NOT EXISTS covered (
     key TEXT PRIMARY KEY, date TEXT, slug TEXT, on_this_day TEXT, quote TEXT, ts INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS ideas (id INTEGER PRIMARY KEY AUTOINCREMENT, note TEXT, ts INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS likes (text TEXT PRIMARY KEY)`,
  `CREATE TABLE IF NOT EXISTS dislikes (text TEXT PRIMARY KEY)`,
];

export function coveredKey(row: { on_this_day: string }): string {
  return row.on_this_day.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

export interface MemorySnapshot {
  covered: Array<{ date: string; slug: string; on_this_day: string; quote: string }>;
  ideas: string[];
  likes: string[];
  dislikes: string[];
  notes: string;
}

export function serializeMemory(m: MemorySnapshot, title = "This desk"): string {
  const header = `# ${title} — working memory (snapshot from the Rookery agent).\n`;
  return header + stringify(m, { lineWidth: 0 });
}
