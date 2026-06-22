import { describe, it, expect } from "vitest";
import { slugify, postPath, buildPost } from "../src/format";

const when = new Date("2026-06-23T10:05:00Z");

describe("format", () => {
  it("slugifies", () => {
    expect(slugify("On This Day: The Moon!")).toBe("on-this-day-the-moon");
  });

  it("builds the UTC post path", () => {
    expect(postPath("the-almanac", when, "good-run-weather")).toBe(
      "authors/the-almanac/posts/2026-06-23T1005-the-almanac-good-run-weather.md",
    );
  });

  it("builds a post with frontmatter and forced desk tag", () => {
    const md = buildPost({
      author: "the-almanac",
      title: "A Cool, Clear Friday",
      date: when,
      tags: ["weather"],
      summary: "Layer up; clear skies and a frost note from 1959.",
      body: "Good morning.\n\n**Sources**\n- [Open-Meteo](https://open-meteo.com/)\n",
    });
    expect(md).toContain('title: "A Cool, Clear Friday"');
    expect(md).toContain('author: "the-almanac"');
    expect(md).toMatch(/tags: \["the-almanac", "weather"\]/);
    expect(md).toContain("date: 2026-06-23T10:05:00");
    expect(md.trimStart().startsWith("---")).toBe(true);

    // frontmatter closes with --- and the body follows it
    const fmEnd = md.indexOf("\n---\n");
    expect(fmEnd).toBeGreaterThan(0);
    expect(md.slice(fmEnd)).toContain("Good morning.");

    // field order is title → date → author → tags → summary
    const at = (k: string) => md.indexOf(k);
    expect(at("title:")).toBeLessThan(at("date:"));
    expect(at("date:")).toBeLessThan(at("author:"));
    expect(at("author:")).toBeLessThan(at("tags:"));
    expect(at("tags:")).toBeLessThan(at("summary:"));
  });

  it("preserves double quotes in the title (no lossy substitution)", () => {
    const md = buildPost({
      author: "the-almanac",
      title: 'She said "good morning"',
      date: when,
      tags: [],
      summary: "s",
      body: "b",
    });
    expect(md).toContain('title: "She said \\"good morning\\""');
  });
});
