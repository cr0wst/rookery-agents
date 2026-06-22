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

/**
 * Fan out today's shift to every configured desk (env.DESKS). Each desk runs in
 * its own DO, isolated so one desk's failure never aborts the others. Shared by
 * the cron trigger and the manual /run endpoint.
 */
async function runShift(env: Env): Promise<DeskResult[]> {
  const ns = env.Desk as unknown as DurableObjectNamespace<Desk>;
  const desks = env.DESKS.split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return Promise.all(
    desks.map(async (name): Promise<DeskResult> => {
      try {
        const desk = await getAgentByName(ns, name);
        const r = await desk.tick();
        console.log(`[${name}] ${r.filed ? `filed: ${r.title}` : "stood down (slow day)"}`);
        return { desk: name, ...r };
      } catch (e) {
        const error = e instanceof Error ? e.message : String(e);
        console.error(`[${name}] shift failed: ${error}`);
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
      const which = url.searchParams.get("desk");
      if (which) {
        const ns = env.Desk as unknown as DurableObjectNamespace<Desk>;
        const desk = await getAgentByName(ns, which);
        const r = await desk.tick();
        return Response.json({ desk: which, ...r });
      }
      ctx.waitUntil(runShift(env).then(() => undefined));
      return new Response("triggered all desks\n", { status: 202 });
    }

    return (await routeAgentRequest(request, env)) ?? new Response("Rookery newsroom", { status: 200 });
  },

  // Cron trigger (wrangler.jsonc `triggers.crons`) wakes every desk for its shift.
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runShift(env).then(() => undefined));
  },
};
