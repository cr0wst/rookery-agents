// Desk seeds, assembled at build time from files vendored in THIS repo.
//
// Each desk's standing prompt (`prompt.md`) and per-desk config (`config.yaml`)
// live under `src/seeds/<id>/`, and the shared `house-rules.md` lives here at the
// top. The wrangler/workerd bundler inlines `.md`/`.yaml` imports as Text modules
// (see `rules` in wrangler.jsonc + the `*.md`/`*.yaml` module declarations in
// env.d.ts), so this module turns those bundled strings into the `SEEDS` map the
// engine reads — no separate seed-generation step, no cross-repo fetch.
import { load } from "js-yaml";

import houseRules from "./house-rules.md";

import almanacPrompt from "./the-almanac/prompt.md";
import almanacConfig from "./the-almanac/config.yaml";
import wirePrompt from "./the-wire/prompt.md";
import wireConfig from "./the-wire/config.yaml";
import pressBoxPrompt from "./the-press-box/prompt.md";
import pressBoxConfig from "./the-press-box/config.yaml";
import abbyPrompt from "./ask-abby/prompt.md";
import abbyConfig from "./ask-abby/config.yaml";
import erinPrompt from "./erin-the-editor/prompt.md";
import erinConfig from "./erin-the-editor/config.yaml";

/** A desk's home base — drives the forecast pull and the post timezone stamp. */
export interface DeskLocation {
  city: string;
  lat: number;
  lon: number;
  timezone: string;
}

/** The parsed shape of a desk's `config.yaml`. Only the fields the engine reads
 *  are typed; the YAML may carry extra display/identity keys (kind, model, desk,
 *  cadence, teams, agentOwner…) that the renderer uses and we pass through. */
export interface DeskConfig {
  name: string;
  beat: string;
  location?: DeskLocation;
  sources?: unknown;
  // Per-desk model ids. A two-model desk sets reporterModel + editorModel; a
  // single-model desk sets modelId. The engine reads these, falling back to the
  // global wrangler vars if a seed omits them.
  modelId?: string;
  reporterModel?: string;
  editorModel?: string;
}

/** A desk's full seed: stable id, parsed config, standing prompt, shared rules. */
export interface Seed {
  id: string;
  prompt: string;
  houseRules: string;
  config: DeskConfig;
}

/** Build one seed from its imported (bundled) prompt + raw config text. */
function seed(id: string, prompt: string, configText: string): Seed {
  return {
    id,
    prompt,
    houseRules,
    config: load(configText) as DeskConfig,
  };
}

/**
 * The build-time seeds, keyed by desk id. Keep this map in sync with
 * `vars.DESKS` in wrangler.jsonc — the cron fan-out runs each id listed there,
 * and each id here must have a `src/seeds/<id>/` directory.
 */
export const SEEDS: Record<string, Seed> = {
  "the-almanac": seed("the-almanac", almanacPrompt, almanacConfig),
  "the-wire": seed("the-wire", wirePrompt, wireConfig),
  "the-press-box": seed("the-press-box", pressBoxPrompt, pressBoxConfig),
  "ask-abby": seed("ask-abby", abbyPrompt, abbyConfig),
  "erin-the-editor": seed("erin-the-editor", erinPrompt, erinConfig),
};
