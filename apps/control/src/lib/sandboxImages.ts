// Which images a sandbox may run. A sandbox image is always pulled from its registry (never taken from the node's
// local image cache, which also holds other tenants' builds), so only images on an allowlist are accepted:
//  - the platform defaults: the runtime images (SANDBOX_IMAGES) and the git-capable tool images (SANDBOX_TOOL_IMAGES);
//  - repository prefixes an operator lists in NAV_SANDBOX_IMAGES (comma-separated, e.g. "python,ghcr.io/acme/");
//  - prefixes a workspace admin adds for that workspace through the API (PUT /workspaces/:ws/sandbox-images),
//    unless the operator turns that off with NAV_SANDBOX_WORKSPACE_IMAGES=0.
// NAV's own build tags (nav/...), local registries and bare image IDs never qualify, whatever any list says.
import { SANDBOX_IMAGES, SANDBOX_TOOL_IMAGES } from '@nav/shared';
import { one } from '../db/pool.ts';

/** Whether workspaces may keep their own allowlist (operators can reserve the decision for themselves). */
export const workspaceImagesEnabled = () => process.env.NAV_SANDBOX_WORKSPACE_IMAGES !== '0';

/** A workspace's own allowlisted prefixes (none when the operator disabled workspace allowlists). */
export async function workspaceImagePrefixes(workspaceId: string): Promise<string[]> {
  if (!workspaceImagesEnabled()) return [];
  const r = await one<{ sandbox_image_prefixes: string[] | null }>('SELECT sandbox_image_prefixes FROM workspaces WHERE id = $1', [workspaceId]);
  return (r?.sandbox_image_prefixes ?? []).map((p) => canonical(p)).filter(Boolean);
}

/** Null when `prefix` may go on an allowlist, otherwise why not. */
export function imagePrefixError(prefix: string): string | null {
  const p = canonical(prefix);
  if (!p || p.length > 255 || !/^[a-z0-9][a-z0-9._\-/:]*$/.test(p)) return 'a prefix is a repository name or the start of one, e.g. "python", "ghcr.io/acme/"';
  return forbiddenImageReason(p.endsWith('/') || p.endsWith(':') ? `${p}x` : p);
}

/** The defaults every workspace may use without any allowlist. */
export const DEFAULT_SANDBOX_IMAGES = () => [...Object.values(SANDBOX_IMAGES), ...SANDBOX_TOOL_IMAGES];

/** Drops the implicit Docker Hub registry and library/ namespace: docker.io/library/python:3 -> python:3. */
function canonical(ref: string): string {
  return ref.trim().toLowerCase().replace(/^(?:docker\.io|index\.docker\.io|registry-1\.docker\.io)\//, '').replace(/^library\//, '');
}

export function sandboxImagePrefixes(env = process.env.NAV_SANDBOX_IMAGES): string[] {
  return (env ?? '').split(',').map((p) => canonical(p)).filter(Boolean);
}

/**
 * The rules every node enforces whatever the allowlist says: a reference must name a repository (not an image ID
 * or a bare digest, which only identify something in the local cache), and never NAV's own build images.
 */
export function forbiddenImageReason(ref: string): string | null {
  const r = canonical(ref);
  if (!r || !/^[a-z0-9][a-z0-9._\-/:@]*$/.test(r)) return 'not a valid image reference';
  if (r.startsWith('sha256:') || /^[0-9a-f]{12,64}$/.test(r)) return 'image IDs and bare digests are not allowed; name a repository';
  if (r.startsWith('nav/') || /^(localhost|127\.)/.test(r)) return 'NAV build images and local registries cannot be used for sandboxes';
  return null;
}

/** Null when the reference may be used for a sandbox, otherwise why not. */
export function sandboxImageError(ref: string, prefixes = sandboxImagePrefixes()): string | null {
  const forbidden = forbiddenImageReason(ref);
  if (forbidden) return forbidden;
  const r = canonical(ref);
  const repo = r.split('@')[0];
  if (DEFAULT_SANDBOX_IMAGES().some((d) => canonical(d) === r || canonical(d) === repo)) return null;
  const ok = prefixes.some((p) => {
    if (p.endsWith('/') || p.endsWith(':')) return repo.startsWith(p);
    // A bare repository prefix matches itself and its tags/digests, never a longer name (python != pythonx).
    return repo === p || repo.startsWith(`${p}:`) || repo.startsWith(`${p}/`);
  });
  return ok ? null : `image is not on this workspace's sandbox allowlist (defaults: ${DEFAULT_SANDBOX_IMAGES().join(', ')}; workspace admins add more with PUT /workspaces/:ws/sandbox-images, operators with NAV_SANDBOX_IMAGES)`;
}

/** The repository part of a reference, without tag or digest: ghcr.io:443/a/b:1@sha256:.. -> ghcr.io:443/a/b. */
export function imageRepository(ref: string): string {
  const noDigest = ref.split('@')[0];
  const slash = noDigest.lastIndexOf('/');
  const colon = noDigest.lastIndexOf(':');
  return colon > slash ? noDigest.slice(0, colon) : noDigest;
}
