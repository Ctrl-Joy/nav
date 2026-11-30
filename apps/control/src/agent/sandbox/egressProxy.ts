// The node's egress proxy for sandboxes with an allow-list of hosts. Such a sandbox sits on an internal-only
// network (no route out), and HTTP_PROXY / HTTPS_PROXY point at this proxy on the network's gateway. The proxy
// identifies the sandbox by the credentials in its proxy URL (a per-sandbox token derived from the master key,
// so it survives agent restarts) and lets a request through only when the host is on that sandbox's list:
//   - CONNECT host:port (HTTPS and anything else tunnelled): a blind TCP tunnel to an allowed host.
//   - Absolute-form requests (http://host/...): forwarded. When the sandbox has a credential for that host, the
//     request goes upstream over HTTPS with the credential's header set; the sandbox never sees the value. So a
//     tool that should get an injected API key calls http://api.example.com (the proxy upgrades it to TLS).
// Names are resolved here, and a host that resolves to a private, loopback, link-local or CGNAT address is refused,
// so an allow-list entry can never become a way into the node's networks (the connection is pinned to the
// address that was checked, which also defeats DNS rebinding).
import { createHmac, timingSafeEqual } from 'node:crypto';
import dns from 'node:dns/promises';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import https from 'node:https';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { parseCidr, inCidr, type Cidr } from '@nav/shared/cidr';
import type { SandboxEgressCredential } from '@nav/shared';
import { BLOCKED_RANGES } from './firewall.ts';

export const DEFAULT_PROXY_PORT = Number(process.env.NAV_SANDBOX_PROXY_PORT ?? 3128);

export interface EgressPolicy { allowedHosts: string[]; credentials: SandboxEgressCredential[] }

const policies = new Map<string, EgressPolicy>();

export function setEgressPolicy(sandboxId: string, policy: EgressPolicy): void {
  policies.set(sandboxId, { allowedHosts: policy.allowedHosts.map((h) => h.toLowerCase()), credentials: policy.credentials });
}

export function clearEgressPolicy(sandboxId: string): void {
  policies.delete(sandboxId);
}

/** The password a sandbox presents to the proxy (username: its id). */
export function proxyToken(sandboxId: string): string {
  const key = process.env.NAV_MASTER_KEY;
  if (!key) throw new Error('NAV_MASTER_KEY must be set');
  return createHmac('sha256', key).update(`nav:sandbox-egress-proxy:v1:${sandboxId}`).digest('base64url');
}

/** The proxy URL put into a sandbox's environment. */
export function proxyUrl(sandboxId: string, host: string, port: number): string {
  return `http://${sandboxId}:${proxyToken(sandboxId)}@${host}:${port}`;
}

/** Environment variables that route the usual tools (curl, git, npm, pip, Node's fetch) through the proxy. */
export function proxyEnv(sandboxId: string, host: string, port: number): Record<string, string> {
  const url = proxyUrl(sandboxId, host, port);
  return {
    HTTP_PROXY: url, HTTPS_PROXY: url, http_proxy: url, https_proxy: url,
    NO_PROXY: 'localhost,127.0.0.1,::1', no_proxy: 'localhost,127.0.0.1,::1',
    NODE_USE_ENV_PROXY: '1',
    npm_config_proxy: url, npm_config_https_proxy: url,
  };
}

/** Valid allow-list entries: a host name, or *.suffix for every subdomain of suffix (not the suffix itself). */
export const HOST_PATTERN = /^(\*\.)?(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

export function hostAllowed(host: string, patterns: string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  return patterns.some((p) => (p.startsWith('*.') ? h.endsWith(p.slice(1)) && h.length > p.length - 1 : h === p));
}

export function credentialFor(host: string, creds: SandboxEgressCredential[]): SandboxEgressCredential | null {
  const h = host.toLowerCase();
  return creds.find((c) => hostAllowed(h, [c.host.toLowerCase()])) ?? null;
}

const blocked: Cidr[] = [...BLOCKED_RANGES, '::1/128', 'fc00::/7', 'fe80::/10', '::/128', '::ffff:0:0/96'].map((c) => parseCidr(c)!).filter(Boolean);

export function addressBlocked(ip: string): boolean {
  return blocked.some((c) => inCidr(ip, c));
}

/** Resolves a host to one public address, or explains why it may not be reached. */
export async function resolvePublic(host: string, lookup = dns.lookup): Promise<{ address: string; family: number } | { error: string }> {
  if (net.isIP(host)) return addressBlocked(host) ? { error: 'private address' } : { address: host, family: net.isIP(host) };
  const addrs = await lookup(host, { all: true, verbatim: true }).catch(() => [] as { address: string; family: number }[]);
  if (!addrs.length) return { error: 'host not found' };
  if (addrs.some((a) => addressBlocked(a.address))) return { error: 'host resolves to a private address' };
  return addrs[0];
}

/** Which sandbox a request comes from: Proxy-Authorization basic credentials (id + derived token). */
export function identify(header: string | undefined): string | null {
  const m = /^Basic\s+(\S+)$/i.exec(header ?? '');
  if (!m) return null;
  const raw = Buffer.from(m[1], 'base64').toString('utf8');
  const i = raw.indexOf(':');
  if (i < 1) return null;
  const id = decodeURIComponent(raw.slice(0, i));
  const token = decodeURIComponent(raw.slice(i + 1));
  if (!/^[a-z0-9_]+$/.test(id)) return null;
  const want = Buffer.from(proxyToken(id));
  const got = Buffer.from(token);
  return got.length === want.length && timingSafeEqual(got, want) ? id : null;
}

const HOP = new Set(['connection', 'keep-alive', 'proxy-authorization', 'proxy-authenticate', 'proxy-connection', 'te', 'trailer', 'transfer-encoding', 'upgrade']);

function deny(res: ServerResponse, status: number, message: string): void {
  const body = `${message}\n`;
  res.writeHead(status, { 'content-type': 'text/plain', 'content-length': Buffer.byteLength(body), ...(status === 407 ? { 'proxy-authenticate': 'Basic realm="nav-sandbox"' } : {}) });
  res.end(body);
}

function denySocket(socket: Duplex, status: number, message: string): void {
  const extra = status === 407 ? 'Proxy-Authenticate: Basic realm="nav-sandbox"\r\n' : '';
  socket.end(`HTTP/1.1 ${status} ${http.STATUS_CODES[status]}\r\n${extra}Content-Type: text/plain\r\nContent-Length: ${Buffer.byteLength(message) + 1}\r\nConnection: close\r\n\r\n${message}\n`);
}

export interface ProxyOptions { log?: (m: string) => void; lookup?: typeof dns.lookup; upstreamPort?: (host: string) => number }

export function createEgressProxy(opts: ProxyOptions = {}): http.Server {
  const log = opts.log ?? ((m: string) => console.warn(`[agent] egress proxy: ${m}`));
  const lookup = opts.lookup ?? dns.lookup;

  const server = http.createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const id = identify(req.headers['proxy-authorization']);
    const policy = id ? policies.get(id) : null;
    if (!id || !policy) return deny(res, 407, 'proxy authentication required (use the HTTP_PROXY of the sandbox)');
    let url: URL;
    try {
      url = new URL(req.url ?? '');
    } catch {
      return deny(res, 400, 'only absolute-form requests are accepted');
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return deny(res, 400, 'unsupported scheme');
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (!hostAllowed(host, policy.allowedHosts)) return deny(res, 403, `${host} is not on this sandbox's list of allowed hosts`);
    const target = await resolvePublic(host, lookup);
    if ('error' in target) return deny(res, 403, `${host}: ${target.error}`);
    const cred = credentialFor(host, policy.credentials);
    // With a credential the request always goes upstream over TLS, so the injected value is never sent in clear.
    const secure = url.protocol === 'https:' || !!cred;
    const port = url.port ? Number(url.port) : secure ? 443 : 80;
    const headers: Record<string, string | string[]> = {};
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !HOP.has(k)) headers[k] = v;
    headers.host = url.port && !(cred && url.protocol === 'http:') ? `${host}:${url.port}` : host;
    if (cred) headers[cred.header.toLowerCase()] = cred.value;
    const lib = secure ? https : http;
    const upstream = lib.request({
      host: target.address, family: target.family, port: cred && url.protocol === 'http:' ? (opts.upstreamPort?.(host) ?? 443) : port,
      servername: secure && !net.isIP(host) ? host : undefined,
      method: req.method, path: `${url.pathname}${url.search}`, headers, timeout: 60_000,
    }, (up) => {
      const out: Record<string, string | string[]> = {};
      for (const [k, v] of Object.entries(up.headers)) if (v !== undefined && !HOP.has(k)) out[k] = v;
      res.writeHead(up.statusCode ?? 502, out);
      up.pipe(res);
    });
    upstream.on('timeout', () => upstream.destroy(new Error('upstream timed out')));
    upstream.on('error', (err) => { if (!res.headersSent) deny(res, 502, `upstream error: ${err.message}`); else res.destroy(); });
    req.pipe(upstream);
  });

  server.on('connect', async (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    const id = identify(req.headers['proxy-authorization']);
    const policy = id ? policies.get(id) : null;
    if (!id || !policy) return denySocket(socket, 407, 'proxy authentication required (use the HTTPS_PROXY of the sandbox)');
    const m = /^\[?([^\]]+?)\]?:(\d{1,5})$/.exec(req.url ?? '');
    if (!m) return denySocket(socket, 400, 'CONNECT needs host:port');
    const [, host, portStr] = m;
    if (!hostAllowed(host, policy.allowedHosts)) return denySocket(socket, 403, `${host} is not on this sandbox's list of allowed hosts`);
    const target = await resolvePublic(host, lookup);
    if ('error' in target) return denySocket(socket, 403, `${host}: ${target.error}`);
    const upstream = net.connect({ host: target.address, port: Number(portStr), family: target.family, timeout: 30_000 });
    upstream.once('connect', () => {
      upstream.setTimeout(0);
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('timeout', () => upstream.destroy(new Error('connect timed out')));
    upstream.on('error', (err) => { if (!socket.destroyed) denySocket(socket, 502, `upstream error: ${err.message}`); });
    socket.on('close', () => upstream.destroy());
  });

  server.on('clientError', (_err, socket) => socket.destroy());
  server.on('error', (err) => log((err as Error).message));
  return server;
}

/** Starts the proxy on `host:port`; resolves false (and logs) when it cannot listen there. */
export async function listenEgressProxy(server: http.Server, host: string, port = DEFAULT_PROXY_PORT): Promise<boolean> {
  return new Promise((resolve) => {
    const onError = (err: Error) => {
      console.warn(`[agent] sandbox egress proxy could not listen on ${host}:${port} (${err.message}); sandboxes with allowed hosts get no egress`);
      resolve(false);
    };
    server.once('error', onError);
    server.listen(port, host, () => {
      server.off('error', onError);
      console.log(`[agent] sandbox egress proxy on ${host}:${port}`);
      resolve(true);
    });
  });
}
