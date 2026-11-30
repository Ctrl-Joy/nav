// Serves sandbox preview hosts (sbx-<id>-<port>.<apps domain>, see lib/sandboxPreview.ts) on the control plane:
// checks the caller (preview cookie, or an API key) and relays HTTP and WebSocket traffic to the node, which
// forwards it to the port inside the sandbox. Nothing of the control plane's own API is reachable on these hosts.
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type { FastifyRequest } from 'fastify';
import { nodeToken } from '@nav/shared/artifacts';
import { config } from '@nav/shared/config';
import { one, type Row } from '../db/pool.ts';
import { COOKIE_TTL_S, PREVIEW_AUTH_PATH, PREVIEW_COOKIE, parsePreviewHost, signPreview, verifyPreview } from '../lib/sandboxPreview.ts';
import type { AgentNode } from '../lib/sandboxes.ts';
import { authenticate, workspaceRole } from './auth.ts';
import { liveSandbox } from './routes/sandboxes.ts';
import { cookies } from './shell.ts';

type Verdict = { ok: true; sb: Row; node: AgentNode; viaKey: boolean } | { ok: false; status: number; message: string };

/** Membership checks are repeated on every request, cached briefly so a page load does not hit the DB per asset. */
const allowedCache = new Map<string, number>();
const CACHE_MS = 15_000;

async function memberMayUse(userId: string, workspaceId: string): Promise<boolean> {
  const key = `${userId}|${workspaceId}`;
  if ((allowedCache.get(key) ?? 0) > Date.now()) return true;
  const user = await one('SELECT id, email, name FROM users WHERE id = $1', [userId]);
  if (!user) return false;
  const fake = { headers: {}, cookies: {}, user, authKind: 'session' } as unknown as FastifyRequest;
  const ok = await workspaceRole(fake, workspaceId, 'developer').then(() => true, () => false);
  if (ok) {
    allowedCache.set(key, Date.now() + CACHE_MS);
    if (allowedCache.size > 5000) allowedCache.delete(allowedCache.keys().next().value!);
  }
  return ok;
}

async function authorize(req: IncomingMessage, sid: string, port: number): Promise<Verdict> {
  const sb = await one('SELECT * FROM sandboxes WHERE id = $1', [sid]);
  if (!sb || !(sb.ports ?? []).includes(port)) return { ok: false, status: 404, message: 'There is no preview here.' };
  let userId: string | null = null;
  let viaKey = false;
  const claims = verifyPreview(cookies(req.headers.cookie)[PREVIEW_COOKIE], { sid, port, kind: 'cookie' });
  if (claims) userId = claims.uid;
  else if (req.headers.authorization?.startsWith('Bearer nav_')) {
    const fake = { headers: req.headers, cookies: {}, user: null, authKind: null } as unknown as FastifyRequest;
    await authenticate(fake).catch(() => {});
    if (fake.authKind === 'api_key' && fake.user) {
      userId = (fake.user as { id: string }).id;
      viaKey = true;
    }
  }
  if (!userId) return { ok: false, status: 401, message: 'Sign in to this preview with the link from POST /sandboxes/:id/previews, or send an API key.' };
  if (!(await memberMayUse(userId, sb.workspace_id))) return { ok: false, status: 404, message: 'There is no preview here.' };
  try {
    return { ok: true, sb, node: await liveSandbox(sb), viaKey };
  } catch (err) {
    return { ok: false, status: 409, message: (err as Error).message };
  }
}

function page(res: ServerResponse, status: number, message: string, extra: Record<string, string> = {}): void {
  const body = `<!doctype html><meta charset="utf-8"><title>Sandbox preview</title><body style="font:16px system-ui;margin:4rem auto;max-width:36rem"><h1>Sandbox preview</h1><p>${message.replace(/[<>&]/g, (c) => `&#${c.charCodeAt(0)};`)}</p></body>`;
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store', ...extra });
  res.end(body);
}

const secure = (req: IncomingMessage) => (String(req.headers['x-forwarded-proto'] ?? '').split(',')[0].trim() || config.publicScheme) === 'https';

/** Request headers for the node: our cookie and API key stay here, the node token is added. */
function upstreamHeaders(req: IncomingMessage, viaKey: boolean): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [k, v] of Object.entries(req.headers)) if (v !== undefined) out[k] = v;
  const rest = (req.headers.cookie ?? '').split(';').map((c) => c.trim()).filter((c) => c && !c.startsWith(`${PREVIEW_COOKIE}=`));
  if (rest.length) out.cookie = rest.join('; ');
  else delete out.cookie;
  if (viaKey) delete out.authorization;
  out['x-forwarded-host'] = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '');
  out['x-forwarded-proto'] = secure(req) ? 'https' : 'http';
  out.authorization = `Bearer ${nodeToken()}`;
  return out;
}

/** True when the request is for a sandbox preview host (and is then handled here). */
export function handlePreviewRequest(req: IncomingMessage, res: ServerResponse): boolean {
  const target = parsePreviewHost(req.headers.host);
  if (!target) return false;
  void (async () => {
    const url = req.url ?? '/';
    if (url.split('?')[0] === PREVIEW_AUTH_PATH) {
      const token = new URL(url, 'http://preview').searchParams.get('token') ?? undefined;
      const link = verifyPreview(token, { sid: target.sandboxId, port: target.port, kind: 'link' });
      if (!link || !(await memberMayUse(link.uid, (await one('SELECT workspace_id FROM sandboxes WHERE id = $1', [target.sandboxId]))?.workspace_id ?? ''))) {
        return page(res, 401, 'This sign-in link is invalid or has expired. Ask for a new one (POST /sandboxes/:id/previews).');
      }
      const cookie = signPreview({ sid: link.sid, port: link.port, uid: link.uid, kind: 'cookie' }, COOKIE_TTL_S);
      res.writeHead(302, {
        location: '/', 'cache-control': 'no-store', 'content-length': 0,
        'set-cookie': `${PREVIEW_COOKIE}=${cookie}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${COOKIE_TTL_S}${secure(req) ? '; Secure' : ''}`,
      });
      return void res.end();
    }
    const v = await authorize(req, target.sandboxId, target.port);
    if (!v.ok) return page(res, v.status, v.message);
    const up = http.request({
      host: v.node.address, port: v.node.agent_port, method: req.method, timeout: 300_000,
      path: `/sandboxes/${v.sb.id}/ports/${target.port}${url}`, headers: upstreamHeaders(req, v.viaKey),
    }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on('timeout', () => up.destroy(new Error('timed out')));
    up.on('error', (err) => (res.headersSent ? res.destroy() : page(res, 502, `Could not reach the sandbox's node: ${err.message}`)));
    req.pipe(up);
  })().catch((err) => (res.headersSent ? res.destroy() : page(res, 500, (err as Error).message)));
  return true;
}

/** True when the upgrade is for a sandbox preview host (and is then handled here). */
export function handlePreviewUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): boolean {
  const target = parsePreviewHost(req.headers.host);
  if (!target) return false;
  socket.on('error', () => socket.destroy());
  const fail = (status: number) => socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
  void (async () => {
    const v = await authorize(req, target.sandboxId, target.port);
    if (!v.ok) return fail(v.status);
    const up = http.request({
      host: v.node.address, port: v.node.agent_port, method: req.method,
      path: `/sandboxes/${v.sb.id}/ports/${target.port}${req.url ?? '/'}`, headers: upstreamHeaders(req, v.viaKey),
    });
    up.on('upgrade', (r, upSocket, upHead) => {
      const lines = [`HTTP/1.1 ${r.statusCode ?? 101} ${r.statusMessage ?? 'Switching Protocols'}`];
      for (let i = 0; i < r.rawHeaders.length; i += 2) lines.push(`${r.rawHeaders[i]}: ${r.rawHeaders[i + 1]}`);
      socket.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (upHead.length) socket.write(upHead);
      if (head.length) upSocket.write(head);
      upSocket.pipe(socket);
      socket.pipe(upSocket);
      upSocket.on('error', () => socket.destroy());
      socket.on('close', () => upSocket.destroy());
    });
    up.on('response', (r) => { fail(r.statusCode ?? 502); r.resume(); });
    up.on('error', () => fail(502));
    up.end();
  })().catch(() => fail(500));
  return true;
}
