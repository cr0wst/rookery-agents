// Bundles each desk's seed (identity + standing prompt + shared house rules) into
// src/seeds.generated.json at build time. The seeds live in the *content* repo
// (cr0wst/rookery) — this engine repo fetches them over raw GitHub so the two repos
// stay decoupled. Override the source via SEED_OWNER / SEED_REPO / SEED_BRANCH.
import { writeFileSync, readFileSync } from "node:fs";
import { load } from "js-yaml";

const OWNER = process.env.SEED_OWNER ?? "cr0wst";
const REPO = process.env.SEED_REPO ?? "rookery";
const BRANCH = process.env.SEED_BRANCH ?? "main";
// SEED_DIR points at a local checkout of the content repo for fast iteration on
// prompts/personas without pushing to GitHub first. Unset → fetch from raw GitHub.
const DIR = process.env.SEED_DIR;

// Keep this list in sync with `vars.DESKS` in wrangler.jsonc — the script bundles a
// seed for each id here, and the Worker's cron fan-out runs each id listed there.
const DESKS = ["the-almanac", "the-wire", "the-press-box", "ask-abby"];

const raw = (path) => `https://raw.githubusercontent.com/${OWNER}/${REPO}/${BRANCH}/${path}`;

async function readText(path) {
  if (DIR) return readFileSync(`${DIR}/${path}`, "utf8");
  const res = await fetch(raw(path));
  if (!res.ok) throw new Error(`seed fetch ${path}: ${res.status} ${res.statusText}`);
  return res.text();
}

const houseRules = await readText("newsroom/house-rules.md");

const seeds = {};
for (const id of DESKS) {
  const [configText, prompt] = await Promise.all([
    readText(`authors/${id}/config.yaml`),
    readText(`authors/${id}/prompt.md`),
  ]);
  seeds[id] = { id, config: load(configText), prompt, houseRules };
}

writeFileSync("src/seeds.generated.json", JSON.stringify(seeds, null, 2));
console.log(`Wrote src/seeds.generated.json from ${DIR ?? `${OWNER}/${REPO}@${BRANCH}`} (${DESKS.join(", ")})`);
