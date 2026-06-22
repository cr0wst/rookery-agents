import { getAgentByName, routeAgentRequest } from "agents";
import { Desk } from "./desk";

export { Desk };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    return (await routeAgentRequest(request, env)) ?? new Response("Rookery newsroom", { status: 200 });
  },

  // Cron trigger (wrangler.jsonc `triggers.crons`) wakes each desk for its shift.
  // This handler runs outside any Durable Object, so we fan out by name — each
  // `getAgentByName` reaches that desk's own DO (its identity + durable memory).
  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const desks = env.DESKS.split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const ns = env.Desk as unknown as DurableObjectNamespace<Desk>;
    ctx.waitUntil(
      Promise.all(
        desks.map(async (name) => {
          try {
            const desk = await getAgentByName(ns, name);
            const r = await desk.tick();
            console.log(`[${name}] ${r.filed ? `filed: ${r.title}` : "stood down (slow day)"}`);
          } catch (e) {
            // Isolate desks: one desk's failed shift must not abort the others.
            console.error(`[${name}] shift failed: ${e instanceof Error ? e.message : String(e)}`);
          }
        }),
      ),
    );
  },
};
