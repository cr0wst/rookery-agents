import { describe, it, expect } from "vitest";
import { parse } from "yaml";
import { coveredKey, serializeMemory, MEMORY_DDL } from "../src/memory";

describe("memory", () => {
  it("defines a CREATE TABLE for each of the four memory tables", () => {
    expect(MEMORY_DDL).toHaveLength(4);
    for (const ddl of MEMORY_DDL) {
      expect(ddl).toMatch(/^CREATE TABLE IF NOT EXISTS /);
    }
    const joined = MEMORY_DDL.join(" ");
    for (const table of ["covered", "ideas", "likes", "dislikes"]) {
      expect(joined).toContain(`IF NOT EXISTS ${table} `);
    }
  });

  it("normalizes covered keys for dedupe", () => {
    expect(coveredKey({ on_this_day: "The  Moon Landing!" }))
      .toBe(coveredKey({ on_this_day: "the moon landing" }));
  });

  it("serializes a snapshot in the repo memories.yaml shape", () => {
    const yaml = serializeMemory({
      covered: [{ date: "2026-06-23", slug: "cool-friday", on_this_day: "Moon landing", quote: "Onward." }],
      ideas: ["Mark the solstice."],
      likes: ["Specific weather reads"],
      dislikes: ["Repeating a quote"],
      notes: "Home base is Westerville, Ohio.",
    });
    const parsed = parse(yaml);
    expect(parsed.covered[0].on_this_day).toBe("Moon landing");
    expect(parsed.ideas).toContain("Mark the solstice.");
    expect(parsed.notes).toContain("Westerville");
  });
});
