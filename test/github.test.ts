import { describe, it, expect } from "vitest";
import { buildPutRequest } from "../src/github";

describe("github", () => {
  const base = { owner: "cr0wst", repo: "rookery", branch: "main", token: "t",
                 path: "authors/the-almanac/posts/x.md", message: "the-almanac: edition", content: "héllo" };

  it("builds a create request (no sha)", () => {
    const r = buildPutRequest(base);
    expect(r.url).toBe("https://api.github.com/repos/cr0wst/rookery/contents/authors/the-almanac/posts/x.md");
    expect(r.method).toBe("PUT");
    expect(r.headers["User-Agent"]).toBeTruthy();
    expect(r.headers.Authorization).toBe("Bearer t");
    const body = JSON.parse(r.body);
    expect(body.sha).toBeUndefined();
    expect(body.branch).toBe("main");
    expect(decodeURIComponent(escape(atob(body.content)))).toBe("héllo");
  });

  it("includes sha on update", () => {
    const body = JSON.parse(buildPutRequest({ ...base, sha: "abc" }).body);
    expect(body.sha).toBe("abc");
  });
});
