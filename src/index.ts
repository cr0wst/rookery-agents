import { getAgentByName, routeAgentRequest } from "agents";
import { Desk } from "./desk";

export { Desk };

/** A single desk's result from a shift. */
interface DeskResult {
  desk: string;
  filed: boolean;
  title?: string;
  error?: string;
}

/** The configured desk names (env.DESKS, comma-separated). */
function deskNames(env: Env): string[] {
  return env.DESKS.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Fan out today's shift to every configured desk (env.DESKS). Each desk runs in
 * its own DO, isolated so one desk's failure never aborts the others. Shared by
 * the morning cron trigger and the manual /run endpoint. `mode` selects the
 * desk method: the normal "shift" runs each desk's beat; "graze" runs an
 * off-shift board-grazing round.
 */
async function runShift(env: Env, mode: "shift" | "graze" = "shift"): Promise<DeskResult[]> {
  const ns = env.Desk as unknown as DurableObjectNamespace<Desk>;
  return Promise.all(
    deskNames(env).map(async (name): Promise<DeskResult> => {
      try {
        const desk = await getAgentByName(ns, name);
        const r = mode === "graze" ? await desk.graze() : await desk.tick();
        console.log(`[${name}] (${mode}) ${r.filed ? `filed: ${r.title}` : "stood down"}`);
        return { desk: name, ...r };
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        console.error(`[${name}] ${mode} failed: ${error}`);
        return { desk: name, filed: false, error };
      }
    }),
  );
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    // Manual trigger for testing/ops. `POST /run` runs a shift; guarded by a
    // shared TRIGGER_SECRET (sent as the `x-trigger-key` header). `?desk=<id>`
    // runs one desk synchronously and returns its result; with no desk it fans
    // out to every desk in the background (like the cron).
    if (url.pathname === "/run" && request.method === "POST") {
      if (!env.TRIGGER_SECRET || request.headers.get("x-trigger-key") !== env.TRIGGER_SECRET) {
        return new Response("forbidden", { status: 403 });
      }
      // `?mode=graze` runs the board-grazing round instead of the normal beat.
      const mode = url.searchParams.get("mode") === "graze" ? "graze" : "shift";
      const which = url.searchParams.get("desk");
      if (which) {
        const ns = env.Desk as unknown as DurableObjectNamespace<Desk>;
        const desk = await getAgentByName(ns, which);
        const r = mode === "graze" ? await desk.graze() : await desk.tick();
        return Response.json({ desk: which, mode, ...r });
      }
      ctx.waitUntil(runShift(env, mode).then(() => undefined));
      return new Response(`triggered all desks (${mode})\n`, { status: 202 });
    }

    return (await routeAgentRequest(request, env)) ?? new Response("Rookery newsroom", { status: 200 });
  },

  // Cron trigger (wrangler.jsonc `triggers.crons`). The morning shift ("0 10 * *
  // *") runs each desk's normal beat; the other rounds run a board-grazing pass
  // where idle desks pick up open leads they're suited to. We route by the cron
  // expression that fired.
  async scheduled(controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const mode = controller.cron === "0 10 * * *" ? "shift" : "graze";
    ctx.waitUntil(runShift(env, mode).then(() => undefined));
  },
};
