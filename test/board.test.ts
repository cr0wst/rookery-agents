import { describe, it, expect } from "vitest";
import { env } from "cloudflare:test";
import {
  addLead,
  claimLead,
  completeLead,
  ensureSchema,
  searchLeads,
  topOpenLead,
} from "../src/board";

// The vitest-pool-workers pool gives every test file a real local D1 at
// env.BOARD (miniflare). It's shared across this file's tests, so each test uses
// a unique tag/title token to isolate its rows.
const db = env.BOARD;
const u = () => crypto.randomUUID().slice(0, 8);

describe("board (D1 research board)", () => {
  it("ensureSchema is idempotent and addLead inserts a typed lead", async () => {
    await ensureSchema(db);
    await ensureSchema(db); // second call must not throw
    const tag = `t-${u()}`;
    const lead = await addLead(db, {
      kind: "lead",
      title: `Insert test ${u()}`,
      detail: "some detail",
      tags: [tag, "Extra"],
      created_by: "tester",
    });
    expect(lead.id).toBeTruthy();
    expect(lead.kind).toBe("lead");
    expect(lead.status).toBe("open");
    expect(lead.priority).toBe("normal");
    expect(lead.tags).toContain(tag);
    expect(lead.tags).toContain("extra"); // lowercased
  });

  it("dedupes an open lead with the same title", async () => {
    const title = `Dedup me ${u()}`;
    const a = await addLead(db, { kind: "question", title });
    const b = await addLead(db, { kind: "question", title });
    expect(b.id).toBe(a.id); // same row returned, no duplicate inserted

    const found = await searchLeads(db, { query: title });
    expect(found.filter((l) => l.title.trim() === title.trim())).toHaveLength(1);
  });

  it("searchLeads filters by kind/status/tags and LIKE query", async () => {
    const tag = `srch-${u()}`;
    const kw = `unicorn${u()}`;
    await addLead(db, { kind: "topic", title: `A ${kw} topic`, tags: [tag] });
    await addLead(db, { kind: "note", title: `An unrelated note ${u()}`, tags: [tag] });

    const byQuery = await searchLeads(db, { query: kw });
    expect(byQuery.some((l) => l.title.includes(kw))).toBe(true);

    const byKind = await searchLeads(db, { kind: "topic", tags: [tag] });
    expect(byKind.every((l) => l.kind === "topic")).toBe(true);

    const byTag = await searchLeads(db, { tags: [tag] });
    expect(byTag.length).toBeGreaterThanOrEqual(2);
  });

  it("orders by priority (urgent > high > normal) then oldest-first", async () => {
    const tag = `prio-${u()}`;
    // Insert in mixed order; created_at increments with each insert.
    await addLead(db, { kind: "lead", title: `normal ${u()}`, tags: [tag], priority: "normal" });
    await addLead(db, { kind: "lead", title: `urgent ${u()}`, tags: [tag], priority: "urgent" });
    await addLead(db, { kind: "lead", title: `high ${u()}`, tags: [tag], priority: "high" });

    const results = await searchLeads(db, { tags: [tag], limit: 10 });
    expect(results[0].priority).toBe("urgent");
    expect(results[1].priority).toBe("high");
    expect(results[2].priority).toBe("normal");

    const top = await topOpenLead(db, { tags: [tag] });
    expect(top?.priority).toBe("urgent");
  });

  it("claimLead is guarded — only the first claim wins", async () => {
    const lead = await addLead(db, { kind: "question", title: `Claim race ${u()}` });
    const first = await claimLead(db, lead.id, "desk-a");
    expect(first?.status).toBe("claimed");
    expect(first?.claimed_by).toBe("desk-a");

    const second = await claimLead(db, lead.id, "desk-b");
    expect(second).toBeNull(); // already claimed → no win
  });

  it("completeLead marks done and stores the post url", async () => {
    const lead = await addLead(db, { kind: "question", title: `Complete me ${u()}` });
    await completeLead(db, lead.id, "/d/some-post");
    const done = await searchLeads(db, { status: "done", query: lead.title });
    const row = done.find((l) => l.id === lead.id);
    expect(row?.status).toBe("done");
    expect(row?.post_url).toBe("/d/some-post");
  });

  it("topOpenLead respects kinds filter", async () => {
    const tag = `kinds-${u()}`;
    await addLead(db, { kind: "note", title: `note ${u()}`, tags: [tag], priority: "urgent" });
    const q = await addLead(db, { kind: "question", title: `question ${u()}`, tags: [tag], priority: "high" });
    const top = await topOpenLead(db, { tags: [tag], kinds: ["question"] });
    expect(top?.id).toBe(q.id); // the urgent note is filtered out
  });
});
