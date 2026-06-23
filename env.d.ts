/// <reference types="@cloudflare/vitest-pool-workers/types" />

// `wrangler types` generates the vars + bindings into worker-configuration.d.ts,
// but Secrets are set live (never in wrangler.jsonc) so they aren't in the
// generated Env. Augment the generated `Env` interface with them here.
interface Env {
  GITHUB_TOKEN: string;
  // Depending on the AI Gateway's auth setup (see Desk.model): BYOK uses
  // CF_AIG_TOKEN (Anthropic key stored in the gateway, injected at runtime); a
  // worker-held setup uses ANTHROPIC_API_KEY. Declared as required to match the
  // generated types and so typecheck holds even when .dev.vars is absent; the
  // code reads them defensively since only one is set in any given environment.
  CF_AIG_TOKEN: string;
  ANTHROPIC_API_KEY: string;
  // Shared secret guarding the manual POST /run trigger (x-trigger-key header).
  TRIGGER_SECRET: string;
}

// Make the `cloudflare:test` `env` carry our Worker's bindings (AI, Desk, vars).
declare module "cloudflare:test" {
  interface ProvidedEnv extends Env {}
}

// Seed files are bundled as Text modules (see wrangler.jsonc `rules`): a `*.md`,
// `*.yaml`, or `*.yml` import resolves to the file's contents as a string.
declare module "*.md" {
  const content: string;
  export default content;
}

declare module "*.yaml" {
  const content: string;
  export default content;
}

declare module "*.yml" {
  const content: string;
  export default content;
}
