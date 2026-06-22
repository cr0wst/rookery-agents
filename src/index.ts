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
          const desk = await getAgentByName(ns, name);
          await desk.tick();
        }),
      ),
    );
  },
};
