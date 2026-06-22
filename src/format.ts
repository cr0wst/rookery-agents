export function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
}

function utcStamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}`;
}

export function postPath(author: string, date: Date, slug: string): string {
  return `authors/${author}/posts/${utcStamp(date)}-${author}-${slugify(slug)}.md`;
}

import type { Cost } from "./cost";

export interface PostInput {
  author: string;
  title: string;
  date: Date;
  tags: string[];
  summary: string;
  body: string;
  cost?: Cost;
}

// YAML double-quoted scalar: escape backslashes and double-quotes so titles/summaries
// containing quotes survive intact (the Almanac closes with quotes).
function yamlDQ(s: string): string {
  return `"${s.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

// Render an optional `cost:` YAML block (2-space indent). Numbers only, so no
// quoting/escaping is needed; emitted between `summary:` and the closing `---`.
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

export function buildPost(p: PostInput): string {
  const tags = [p.author, ...p.tags.filter((t) => t !== p.author)];
  const tagList = tags.map((t) => yamlDQ(t)).join(", ");
  const fm = [
    "---",
    `title: ${yamlDQ(p.title)}`,
    `date: ${p.date.toISOString().slice(0, 19)}`,
    `author: ${yamlDQ(p.author)}`,
    `tags: [${tagList}]`,
    `summary: ${yamlDQ(p.summary)}`,
    ...(p.cost ? costBlock(p.cost) : []),
    "---",
  ].join("\n");
  return `${fm}\n${p.body.trimStart()}`;
}
