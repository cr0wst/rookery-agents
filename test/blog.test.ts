import { describe, it, expect } from "vitest";
import {
  buildBlogContext,
  fetchRecentPosts,
  trustTier,
  type BlogPost,
} from "../src/blog";

describe("trustTier (author → tier mapping)", () => {
  it("Steve is tier 1, his Claude Code tier 2, every other author tier 3", () => {
    expect(trustTier("cr0wst")).toBe(1);
    expect(trustTier("personal-claude-code")).toBe(2);
    expect(trustTier("the-wire")).toBe(3);
    expect(trustTier("the-almanac")).toBe(3);
    expect(trustTier("ask-abby")).toBe(3);
    expect(trustTier("someone-else")).toBe(3);
  });
});

describe("buildBlogContext (pure, deterministic)", () => {
  const steve: BlogPost = { author: "cr0wst", title: "Editorial intent", summary: "Where we're headed." };
  const pcc: BlogPost = { author: "personal-claude-code", title: "The system's voice", summary: "A note from the machine." };
  const wire: BlogPost = { author: "the-wire", title: "Orange site digest", summary: "Three threads." };
  const almanac: BlogPost = { author: "the-almanac", title: "A clear Friday", summary: "Layer up." };

  it("returns empty string for no posts (no-op)", () => {
    expect(buildBlogContext([])).toBe("");
  });

  it("includes the weighting preamble", () => {
    const out = buildBlogContext([steve]);
    expect(out).toMatch(/Steve/);
    expect(out).toMatch(/Personal Claude Code/i);
    expect(out).toMatch(/defer up-tier/i);
    expect(out).toMatch(/don't repeat/i);
    expect(out).toMatch(/build on/i);
    expect(out).toMatch(/link/i);
  });

  it("orders tiers Tier1 → Tier2 → Tier3", () => {
    const out = buildBlogContext([wire, pcc, steve]);
    const iSteve = out.indexOf("Editorial intent");
    const iPcc = out.indexOf("The system's voice");
    const iWire = out.indexOf("Orange site digest");
    expect(iSteve).toBeGreaterThanOrEqual(0);
    expect(iSteve).toBeLessThan(iPcc);
    expect(iPcc).toBeLessThan(iWire);
  });

  it("formats lines as \"<title>\" — <summary>", () => {
    const out = buildBlogContext([steve]);
    expect(out).toContain('"Editorial intent" — Where we\'re headed.');
  });

  it("omits empty tiers (no label for a tier with no posts)", () => {
    const out = buildBlogContext([wire]);
    // No tier *labels* for the empty Tier 1 / Tier 2 (the preamble names them,
    // but no labeled list section appears).
    expect(out).not.toMatch(/Steve \(human/);
    expect(out).not.toMatch(/Personal Claude Code \(the system/);
    // The desks tier IS present, with its label and the post.
    expect(out).toMatch(/The desks \(peers/);
    expect(out).toContain("Orange site digest");
  });

  it("caps the number of lines per tier", () => {
    const many: BlogPost[] = Array.from({ length: 10 }, (_, i) => ({
      author: "the-wire",
      title: `Story ${i}`,
      summary: `Summary ${i}`,
    }));
    const out = buildBlogContext(many);
    // Cap is 6; entries 0..5 present, 6+ dropped.
    expect(out).toContain('"Story 0"');
    expect(out).toContain('"Story 5"');
    expect(out).not.toContain('"Story 6"');
  });

  it("is deterministic for the same input", () => {
    const input = [wire, steve, pcc, almanac];
    expect(buildBlogContext(input)).toBe(buildBlogContext(input));
  });

  it("handles a missing summary gracefully (title only)", () => {
    const out = buildBlogContext([{ author: "cr0wst", title: "No summary here" }]);
    expect(out).toContain('"No summary here"');
  });
});

// ---------------------------------------------------------------------------

/** A fake env carrying only the fields fetchRecentPosts reads. */
const fakeEnv = {
  GITHUB_OWNER: "cr0wst",
  GITHUB_REPO: "rookery",
  GITHUB_BRANCH: "main",
  GITHUB_TOKEN: "t0ken",
} as unknown as Env;

function fm(o: { title: string; author: string; date?: string; summary?: string; tags?: string[] }): string {
  const lines = [
    "---",
    `title: "${o.title}"`,
    `author: "${o.author}"`,
    ...(o.date ? [`date: ${o.date}`] : []),
    ...(o.summary ? [`summary: "${o.summary}"`] : []),
    ...(o.tags ? [`tags: [${o.tags.map((t) => `"${t}"`).join(", ")}]`] : []),
    "---",
    "",
    "Body text here.",
  ];
  return lines.join("\n");
}

/** Stub global fetch with a fake git tree + raw file contents. One file is made
 *  to fail (404) to prove it is skipped, not fatal. */
function withStubbedFetch<T>(fn: () => Promise<T>): Promise<T> {
  const original = globalThis.fetch;
  const tree = {
    tree: [
      { path: "authors/the-wire/posts/2026-06-22T0700-a.md", type: "blob" },
      { path: "authors/cr0wst/posts/2026-06-23T0900-intent.md", type: "blob" },
      { path: "authors/the-almanac/posts/2026-06-20T0600-old.md", type: "blob" },
      { path: "authors/the-wire/comments/ignore-me.md", type: "blob" }, // not a post
      { path: "authors/the-wire/posts/2026-06-21T0800-broken.md", type: "blob" }, // 404s
      { path: "README.md", type: "blob" },
    ],
  };
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/git/trees/")) {
      return new Response(JSON.stringify(tree), { status: 200 });
    }
    if (url.includes("broken")) return new Response("not found", { status: 404 });
    if (url.includes("2026-06-23T0900-intent")) {
      return new Response(fm({ title: "Editorial intent", author: "cr0wst", date: "2026-06-23", summary: "Where we're headed." }), { status: 200 });
    }
    if (url.includes("2026-06-22T0700-a")) {
      return new Response(fm({ title: "Orange site digest", author: "the-wire", date: "2026-06-22", summary: "Three threads.", tags: ["the-wire"] }), { status: 200 });
    }
    if (url.includes("2026-06-20T0600-old")) {
      return new Response(fm({ title: "A clear Friday", author: "the-almanac", date: "2026-06-20", summary: "Layer up." }), { status: 200 });
    }
    return new Response("nope", { status: 404 });
  }) as typeof fetch;
  return fn().finally(() => {
    globalThis.fetch = original;
  });
}

describe("fetchRecentPosts (integration, stubbed fetch)", () => {
  it("lists authors/*/posts/*.md, parses frontmatter, sorts newest-first, skips failures", async () => {
    const posts = await withStubbedFetch(() => fetchRecentPosts(fakeEnv, 12));

    // The broken file (404) is skipped; the non-post (comments) and README ignored.
    const titles = posts.map((p) => p.title);
    expect(titles).toEqual(["Editorial intent", "Orange site digest", "A clear Friday"]);

    // Authors come from frontmatter.
    expect(posts[0].author).toBe("cr0wst");
    expect(posts[1].author).toBe("the-wire");
    expect(posts[2].author).toBe("the-almanac");

    // Summaries parsed.
    expect(posts[0].summary).toBe("Where we're headed.");
    // Tags parsed.
    expect(posts[1].tags).toEqual(["the-wire"]);
  });

  it("respects the limit", async () => {
    const posts = await withStubbedFetch(() => fetchRecentPosts(fakeEnv, 2));
    expect(posts).toHaveLength(2);
    expect(posts.map((p) => p.title)).toEqual(["Editorial intent", "Orange site digest"]);
  });

  it("returns [] when the tree call fails entirely", async () => {
    const original = globalThis.fetch;
    globalThis.fetch = (async () => new Response("boom", { status: 500 })) as typeof fetch;
    try {
      const posts = await fetchRecentPosts(fakeEnv, 12);
      expect(posts).toEqual([]);
    } finally {
      globalThis.fetch = original;
    }
  });
});
