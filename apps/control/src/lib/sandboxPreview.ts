// Private previews of ports a sandbox listens on: https://sbx-<id>-<port>.<apps domain>. The edge sends these hosts
// to the control plane (never to a service), which checks who is asking and relays to the sandbox's node.
//
// Access is for workspace developers (the same people who may run commands in the sandbox):
//  - in a browser: POST /sandboxes/:id/previews returns a sign-in URL with a short-lived token; opening it sets a
//    cookie for that one preview host (one host per sandbox and port, so previews never share cookies with each
//    other or with the dashboard);
//  - from code: an API key in `Authorization: Bearer nav_...` (removed before the request reaches the sandbox).
// Tokens and cookies are HMAC-signed with a key derived from the master key and name the sandbox, the port and the
// user; membership is checked again on every request (cached for a few seconds).
import { createHmac, timingSafeEqual } from 'node:crypto';
import { config } from '@nav/shared/config';

export const PREVIEW_COOKIE = '__nav_sbx_preview';
export const PREVIEW_AUTH_PATH = '/__nav/sandbox-auth';
/** Sign-in links are short-lived; the cookie they set lasts a working day. */
export const LINK_TTL_S = 5 * 60;
export const COOKIE_TTL_S = 12 * 3600;

/** Sandbox ids are sbx_ + 18 base32 characters; the host uses the part after the prefix. */
export function previewHost(sandboxId: string, port: number, domain = config.appsDomain): string {
  return `sbx-${sandboxId.replace(/^sbx_/, '')}-${port}.${domain}`;
}

export function previewUrl(sandboxId: string, port: number): string {
  return `${config.publicScheme}://${previewHost(sandboxId, port)}${config.publicPortSuffix}`;
}

/** The sandbox and port a request host names, or null when it is not a sandbox preview host. */
export function parsePreviewHost(hostHeader: string | undefined, domain = config.appsDomain): { sandboxId: string; port: number } | null {
  const host = (hostHeader ?? '').toLowerCase().replace(/:\d+$/, '');
  const suffix = `.${domain.toLowerCase()}`;
  if (!host.endsWith(suffix)) return null;
  const m = /^sbx-([0-9a-z]{6,40})-(\d{1,5})$/.exec(host.slice(0, -suffix.length));
  if (!m) return null;
  const port = Number(m[2]);
  return port >= 1 && port <= 65535 ? { sandboxId: `sbx_${m[1]}`, port } : null;
}

interface Claims { sid: string; port: number; uid: string; exp: number; kind: 'link' | 'cookie' }

function key(): Buffer {
  const k = process.env.NAV_MASTER_KEY;
  if (!k) throw new Error('NAV_MASTER_KEY must be set');
  return createHmac('sha256', k).update('nav:sandbox-preview:v1').digest();
}

export function signPreview(c: Omit<Claims, 'exp'>, ttlSeconds: number, now = Date.now()): string {
  const body = Buffer.from(JSON.stringify({ ...c, exp: Math.floor(now / 1000) + ttlSeconds })).toString('base64url');
  return `${body}.${createHmac('sha256', key()).update(body).digest('base64url')}`;
}

export function verifyPreview(token: string | undefined, want: { sid: string; port: number; kind: Claims['kind'] }, now = Date.now()): Claims | null {
  if (!token) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const good = Buffer.from(createHmac('sha256', key()).update(body).digest('base64url'));
  const got = Buffer.from(sig);
  if (got.length !== good.length || !timingSafeEqual(got, good)) return null;
  let c: Claims;
  try {
    c = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (c.kind !== want.kind || c.sid !== want.sid || c.port !== want.port || typeof c.uid !== 'string') return null;
  return c.exp * 1000 > now ? c : null;
}
