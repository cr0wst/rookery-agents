/// <reference types="@cloudflare/vitest-pool-workers/types" />

// `wrangler types` generates the vars + bindings into worker-configuration.d.ts,
// but GITHUB_TOKEN is a Secret (set live in Task 6, never in wrangler.jsonc) so
// it isn't in the generated Env. Augment the generated `Env` interface here.
interface Env {
  GITHUB_TOKEN: string;
}

// Make the `cloudflare:test` `env` carry our Worker's bindings (AI, Desk, vars).
declare module "cloudflare:test" {
  interface ProvidedEnv extends Env {}
}
