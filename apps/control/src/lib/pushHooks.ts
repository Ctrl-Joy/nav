// Push payloads sent straight to a service's deploy hook: a plain repository webhook (GitHub, GitLab, Gitea or
// Forgejo) pointed at the deploy hook URL makes a service redeploy on push without the GitHub App.

export type HookEvent =
  | { kind: 'none' }
  | { kind: 'ping' }
  | { kind: 'ignored'; event: string }
  | { kind: 'push'; provider: 'github' | 'gitlab' | 'gitea'; ref: string; branch: string | null; deleted: boolean; sha: string | null; message: string; author: string | null; files: string[] };

const header = (headers: Record<string, unknown>, name: string) => {
  const v = headers[name];
  return typeof v === 'string' ? v : Array.isArray(v) && typeof v[0] === 'string' ? v[0] : null;
};

/** GitHub's form-encoded webhooks put the JSON in a `payload` field. */
function payloadOf(body: unknown): any {
  const b = body as { payload?: unknown } | null;
  if (b && typeof b === 'object' && typeof b.payload === 'string') {
    try { return JSON.parse(b.payload); } catch { return {}; }
  }
  return b && typeof b === 'object' ? b : {};
}

const SHA = /^[0-9a-f]{7,40}$/;
const ZERO = /^0+$/;

/** Recognizes a push webhook in a deploy hook request; 'none' when it is an ordinary deploy hook call. */
export function parseHookEvent(headers: Record<string, unknown>, body: unknown): HookEvent {
  const gh = header(headers, 'x-github-event');
  const gl = header(headers, 'x-gitlab-event');
  const gt = header(headers, 'x-gitea-event') ?? header(headers, 'x-forgejo-event') ?? header(headers, 'x-gogs-event');
  if (!gh && !gl && !gt) return { kind: 'none' };
  // Gitea also sends X-GitHub-Event for compatibility: its own header wins.
  const provider = gt ? 'gitea' : gl ? 'gitlab' : 'github';
  const event = (gt ?? gl ?? gh)!.toLowerCase();
  if (event === 'ping') return { kind: 'ping' };
  if (event !== 'push' && event !== 'push hook') return { kind: 'ignored', event };
  const p = payloadOf(body);
  const ref = typeof p.ref === 'string' ? p.ref : '';
  const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null;
  const after = typeof p.checkout_sha === 'string' && p.checkout_sha ? p.checkout_sha : typeof p.after === 'string' ? p.after : '';
  const commits: any[] = Array.isArray(p.commits) ? p.commits : [];
  const head = p.head_commit ?? commits.find((c) => c?.id === after) ?? commits[commits.length - 1] ?? null;
  const deleted = p.deleted === true || (!!after && ZERO.test(after)) || (provider === 'gitlab' && p.checkout_sha === null);
  return {
    kind: 'push',
    provider,
    ref,
    branch,
    deleted,
    sha: SHA.test(after) && !ZERO.test(after) ? after : null,
    message: typeof head?.message === 'string' ? head.message : '',
    author: head?.author?.name ?? head?.author?.username ?? null,
    files: commits.flatMap((c) => [...(c?.added ?? []), ...(c?.modified ?? []), ...(c?.removed ?? [])]).filter((f): f is string => typeof f === 'string'),
  };
}

export const SKIP_MARKER = /\[(skip ci|ci skip|skip nav|nav skip)\]/i;

/** The sha of refs/heads/<branch> in `git ls-remote` output, or null. */
export function headOf(lsRemoteOutput: string, branch: string): string | null {
  for (const line of lsRemoteOutput.split('\n')) {
    const m = /^([0-9a-f]{40})\s+(\S+)$/.exec(line.trim());
    if (m && m[2] === `refs/heads/${branch}`) return m[1];
  }
  return null;
}
