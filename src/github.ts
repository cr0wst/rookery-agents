export interface PutArgs {
  owner: string; repo: string; branch: string; token: string;
  path: string; message: string; content: string; sha?: string;
}

// UTF-8 safe base64 without the deprecated escape/unescape globals; chunked so it
// handles posts/snapshots of any size without blowing the call stack.
function b64utf8(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

export function buildPutRequest(a: PutArgs) {
  return {
    url: `https://api.github.com/repos/${a.owner}/${a.repo}/contents/${a.path}`,
    method: "PUT" as const,
    headers: {
      Authorization: `Bearer ${a.token}`,
      "User-Agent": "rookery-newsroom",
      Accept: "application/vnd.github+json",
    },
    body: JSON.stringify({
      message: a.message,
      content: b64utf8(a.content),
      branch: a.branch,
      ...(a.sha ? { sha: a.sha } : {}),
    }),
  };
}

async function getSha(a: Omit<PutArgs, "content" | "message">): Promise<string | undefined> {
  const res = await fetch(
    `https://api.github.com/repos/${a.owner}/${a.repo}/contents/${a.path}?ref=${a.branch}`,
    { headers: { Authorization: `Bearer ${a.token}`, "User-Agent": "rookery-newsroom", Accept: "application/vnd.github+json" } },
  );
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error(`GitHub GET ${a.path}: ${res.status}`);
  return ((await res.json()) as { sha: string }).sha;
}

export async function commitFile(a: PutArgs): Promise<void> {
  const sha = a.sha ?? (await getSha(a));
  const req = buildPutRequest({ ...a, sha });
  const res = await fetch(req.url, { method: req.method, headers: req.headers, body: req.body });
  if (!res.ok) throw new Error(`GitHub PUT ${a.path}: ${res.status} ${await res.text()}`);
}
