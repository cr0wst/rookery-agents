import { describe, it, expect } from "vitest";
import { parse } from "yaml";
import { slugify, postPath, buildPost, stripLeadingFrontmatter } from "../src/format";

const when = new Date("2026-06-23T10:05:00Z");

describe("format", () => {
  it("slugifies", () => {
    expect(slugify("On This Day: The Moon!")).toBe("on-this-day-the-moon");
  });

  it("builds the post path in the desk's timezone (Eastern by default)", () => {
    // 10:05 UTC is 06:05 in Eastern (EDT, -04:00) on this date.
    expect(postPath("the-almanac", when, "good-run-weather")).toBe(
      "authors/the-almanac/posts/2026-06-23T0605-the-almanac-good-run-weather.md",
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
    expect(md).toContain("date: 2026-06-23T06:05:00-04:00");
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

  it("omits the cost block when no cost is given", () => {
    const md = buildPost({
      author: "the-almanac",
      title: "No Cost Here",
      date: when,
      tags: [],
      summary: "s",
      body: "b",
    });
    expect(md).not.toContain("cost:");
  });

  it("emits a parseable cost block after summary when cost is given", () => {
    const md = buildPost({
      author: "the-almanac",
      title: "With Cost",
      date: when,
      tags: ["weather"],
      summary: "A summary.",
      body: "Body here.",
      cost: {
        usd: 0.012345,
        input_tokens: 2124,
        output_tokens: 801,
        models: [
          { id: "claude-haiku-4-5", input_tokens: 1234, output_tokens: 567 },
          { id: "claude-sonnet-4-6", input_tokens: 890, output_tokens: 234 },
        ],
      },
    });

    // cost block sits after summary and before the closing ---
    expect(md.indexOf("summary:")).toBeLessThan(md.indexOf("cost:"));
    const fm = md.slice(0, md.indexOf("\n---\n", 1));

    // Round-trips through the yaml parser into the exact structure.
    const parsed = parse(fm.replace(/^---\n/, "")) as {
      cost: {
        usd: number;
        input_tokens: number;
        output_tokens: number;
        models: { id: string; input_tokens: number; output_tokens: number }[];
      };
    };
    expect(parsed.cost).toEqual({
      usd: 0.012345,
      input_tokens: 2124,
      output_tokens: 801,
      models: [
        { id: "claude-haiku-4-5", input_tokens: 1234, output_tokens: 567 },
        { id: "claude-sonnet-4-6", input_tokens: 890, output_tokens: 234 },
      ],
    });
  });

  it("strips a leaked leading frontmatter block, keeping the first paragraph", () => {
    const body =
      '---\ntitle: "A Cool, Clear Friday"\ndate: 2026-06-23\nauthor: "the-almanac"\n---\n\nGood morning. The frost held off.\n';
    const out = stripLeadingFrontmatter(body);
    expect(out.startsWith("---")).toBe(false);
    expect(out).not.toContain("title:");
    expect(out.trimStart().startsWith("Good morning.")).toBe(true);
  });

  it("strips a leaked leading frontmatter block but keeps a leading image", () => {
    const body =
      "---\ntitle: x\n---\n\n![sky](https://example.com/sky.jpg)\n\nGood morning.\n";
    const out = stripLeadingFrontmatter(body);
    expect(out.trimStart().startsWith("![sky]")).toBe(true);
    expect(out).toContain("Good morning.");
  });

  it("leaves a normal body untouched", () => {
    const body = "Good morning.\n\nThe forecast holds.\n";
    expect(stripLeadingFrontmatter(body)).toBe(body);
  });

  it("does not treat a thematic break / em-dash line as frontmatter", () => {
    const body = "First thought.\n\n---\n\nSecond thought.\n";
    expect(stripLeadingFrontmatter(body)).toBe(body);
  });

  it("handles CRLF line endings in a leaked frontmatter block", () => {
    const body =
      '---\r\ntitle: "x"\r\nauthor: "the-almanac"\r\n---\r\n\r\nGood morning.\r\n';
    const out = stripLeadingFrontmatter(body);
    expect(out.startsWith("---")).toBe(false);
    expect(out).not.toContain("title:");
    expect(out.replace(/\r/g, "").trimStart().startsWith("Good morning.")).toBe(true);
  });

  it("buildPost emits exactly one frontmatter region even when the body leaks one", () => {
    const leaked =
      '---\ntitle: "Leaked Dupe"\ndate: 2026-06-23\nauthor: "the-almanac"\ntags: ["the-almanac"]\nsummary: "dupe"\n---\n\nGood morning. The real story.\n';
    const md = buildPost({
      author: "the-almanac",
      title: "A Cool, Clear Friday",
      date: when,
      tags: ["weather"],
      summary: "Layer up.",
      body: leaked,
    });

    // Exactly one closing "\n---\n" — the real frontmatter's.
    const fences = md.split("\n---\n").length - 1;
    expect(fences).toBe(1);

    // The real frontmatter is intact and on top.
    expect(md).toContain('title: "A Cool, Clear Friday"');
    expect(md).not.toContain('title: "Leaked Dupe"');

    // The body portion (after the real frontmatter) has no --- fence.
    const fmEnd = md.indexOf("\n---\n");
    const bodyPart = md.slice(fmEnd + "\n---\n".length);
    expect(bodyPart).not.toContain("---");
    expect(bodyPart.trimStart().startsWith("Good morning.")).toBe(true);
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
