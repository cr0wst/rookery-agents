import { describe, it, expect } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import { getAgentByName } from "agents";
import type { Desk, Seed } from "../src/desk";
import { runErinReview, runErinColumn, type EditFn, type ColumnFn } from "../src/erin";
import { SEEDS as seeds } from "../src/seeds";

const deskNs = env.Desk as unknown as DurableObjectNamespace<Desk>;
const erinSeed = (seeds as Record<string, Seed>)["erin-the-editor"];

async function freshDesk(suffix: string) {
  const name = `erin-the-editor-${suffix}-${crypto.randomUUID()}`;
  await getAgentByName(deskNs, name);
  return deskNs.get(deskNs.idFromName(name));
}
/** Point an instance's `seed()` at the bundled Erin seed (its DO name differs). */
function useErinSeed(desk: Desk): void {
  desk.seed = () => erinSeed;
}

/** A published post's raw markdown (frontmatter + body), as the content repo serves it. */
function postMd(title: string, body: string): string {
  return [
    "---",
    `title: "${title}"`,
    "date: 2026-06-23T09:00:00-04:00",
    'author: "the-wire"',
    'tags: ["the-wire"]',
    `summary: "A summary."`,
    "---",
    body,
  ].join("\n");
}

const ORIGINAL_BODY = "Good morning.\n\nHere is the news, somewhat verbosely told.\n\n**Sources**\n- [A](https://example.com/a)\n";

/** A fake editor that returns a light copy-edit. */
const lightEdit: EditFn = async () => ({
  editedBody: "Good morning.\n\nHere is the news.\n\n**Sources**\n- [A](https://example.com/a)\n",
  verdict: "light",
  note: "Tightened a verbose lead; sources intact.",
});

describe("runErinReview (the Editor's Desk — review sidecars)", () => {
  it("happy path: reviews the most-recent unreviewed post → publishes a .erin.md sidecar", async () => {
    const stub = await freshDesk("happy");
    const published: Array<{ path: string; md: string }> = [];

    const edition = await runInDurableObject(stub, async (desk: Desk) => {
      useErinSeed(desk);
      // List one post; it has no sidecar yet (readRepoFile of .erin.md → null).
      desk.readRepoFile = async (path: string) => {
        if (path.endsWith(".erin.md")) return null; // unreviewed
        return postMd("A Quiet Morning", ORIGINAL_BODY); // the post body
      };
      desk.blogContext = async () => "";
      desk.publish = async (path, md) => {
        published.push({ path, md });
      };
      // Inject the post path lister directly so we don't touch GitHub.
      return runErinReview(desk, lightEdit, async () => ["authors/the-wire/posts/2026-06-23T0900-the-wire-quiet.md"]);
    });

    expect(edition).not.toBeNull();
    const sidecar = published.find((p) => p.path.endsWith(".erin.md"));
    expect(sidecar).toBeTruthy();
    expect(sidecar!.path).toBe("authors/the-wire/posts/2026-06-23T0900-the-wire-quiet.erin.md");
    expect(sidecar!.md).toContain("reviewer: erin-the-editor");
    expect(sidecar!.md).toMatch(/verdict: (clean|light|needs-work)/);
    expect(sidecar!.md).toContain("note:");
    expect(sidecar!.md).toContain("Tightened a verbose lead");
    // Erin's edited body is in the sidecar; the verbose original line is gone.
    expect(sidecar!.md).toContain("Here is the news.");
    expect(sidecar!.md).not.toContain("somewhat verbosely told");
  });

  it("skips a post that already has a sidecar, reviewing the next unreviewed one", async () => {
    const stub = await freshDesk("skip");
    const published: Array<{ path: string; md: string }> = [];
    const edited: string[] = [];

    await runInDurableObject(stub, async (desk: Desk) => {
      useErinSeed(desk);
      desk.blogContext = async () => "";
      // First (newest) post already has a sidecar; second does not.
      desk.readRepoFile = async (path: string) => {
        if (path === "authors/the-wire/posts/newest.erin.md") return "---\nreviewer: erin-the-editor\n---\nedited\n";
        if (path === "authors/the-wire/posts/older.erin.md") return null;
        if (path === "authors/the-wire/posts/older.md") return postMd("Older", ORIGINAL_BODY);
        return null;
      };
      desk.publish = async (path, md) => {
        published.push({ path, md });
      };
      const editFn: EditFn = async ({ original }) => {
        edited.push(original);
        return lightEdit({ original } as Parameters<EditFn>[0]);
      };
      return runErinReview(desk, editFn, async () => [
        "authors/the-wire/posts/newest.md",
        "authors/the-wire/posts/older.md",
      ]);
    });

    // Only the older (unreviewed) post got a sidecar.
    const sidecar = published.find((p) => p.path.endsWith(".erin.md"));
    expect(sidecar!.path).toBe("authors/the-wire/posts/older.erin.md");
    expect(edited).toHaveLength(1);
  });

  it("excludes Erin's own posts and .erin.md sidecars from the review queue", async () => {
    const stub = await freshDesk("exclude");
    const published: Array<{ path: string; md: string }> = [];

    const edition = await runInDurableObject(stub, async (desk: Desk) => {
      useErinSeed(desk);
      desk.blogContext = async () => "";
      desk.readRepoFile = async (path: string) => {
        if (path.endsWith(".erin.md")) return null;
        return postMd("Wire piece", ORIGINAL_BODY);
      };
      desk.publish = async (path, md) => {
        published.push({ path, md });
      };
      // Queue includes an Erin post and a sidecar that must be filtered out;
      // only the the-wire post should be reviewed.
      return runErinReview(desk, lightEdit, async () => [
        "authors/erin-the-editor/posts/2026-06-23T1000-erin-the-editor-editors-desk-x.md",
        "authors/the-wire/posts/2026-06-23T0900-the-wire-piece.md",
      ]);
    });

    expect(edition).not.toBeNull();
    const sidecar = published.find((p) => p.path.endsWith(".erin.md"));
    expect(sidecar!.path).toBe("authors/the-wire/posts/2026-06-23T0900-the-wire-piece.erin.md");
  });

  it("stands down (null) when every recent post is already reviewed", async () => {
    const stub = await freshDesk("standdown");
    const published: unknown[] = [];

    const edition = await runInDurableObject(stub, async (desk: Desk) => {
      useErinSeed(desk);
      desk.blogContext = async () => "";
      // Every sidecar exists → nothing unreviewed.
      desk.readRepoFile = async (path: string) => (path.endsWith(".erin.md") ? "---\nreviewer: erin-the-editor\n---\n" : null);
      desk.publish = async (...a) => {
        published.push(a);
      };
      return runErinReview(desk, lightEdit, async () => ["authors/the-wire/posts/done.md"]);
    });

    expect(edition).toBeNull();
    expect(published).toHaveLength(0);
  });
});

const column = {
  title: "On Sources, and the Honest Hedge",
  summary: "A standing note on how the flock cites and qualifies.",
  body: "A pattern worth naming.\n\n**Sources**\n- [House rules](https://example.com/rules)\n",
  slug: "editors-desk-on-sources",
};

const writeColumn: ColumnFn = async () => column;

describe("runErinColumn (the Editor's Desk — signed column)", () => {
  it("files a signed erin-the-editor column when none is recent", async () => {
    const stub = await freshDesk("column");
    const published: Array<{ path: string; md: string }> = [];

    const edition = await runInDurableObject(stub, async (desk: Desk) => {
      useErinSeed(desk);
      desk.blogContext = async () => "";
      desk.publish = async (path, md) => {
        published.push({ path, md });
      };
      // No recent erin column on record → the over-post guard allows one.
      return runErinColumn(desk, writeColumn, async () => []);
    });

    expect(edition?.title).toBe(column.title);
    const post = published.find((p) => p.path.includes("/posts/"));
    expect(post).toBeTruthy();
    expect(post!.path).toContain("authors/erin-the-editor/posts/");
    expect(post!.md).toContain('"erin-the-editor"');
    expect(post!.md).toContain("**Sources**");
  });

  it("over-post guard: stands down (null) when a column is already recent", async () => {
    const stub = await freshDesk("guard");
    const published: unknown[] = [];

    const edition = await runInDurableObject(stub, async (desk: Desk) => {
      useErinSeed(desk);
      desk.blogContext = async () => "";
      desk.publish = async (...a) => {
        published.push(a);
      };
      // A recent erin column already exists in the queue → guard blocks a second.
      return runErinColumn(desk, writeColumn, async () => [
        "authors/erin-the-editor/posts/2026-06-23T1000-erin-the-editor-editors-desk-x.md",
      ]);
    });

    expect(edition).toBeNull();
    expect(published).toHaveLength(0);
  });
});
