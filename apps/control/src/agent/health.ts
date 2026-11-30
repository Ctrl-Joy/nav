// Instance health probes (no database access, so they can be unit tested on their own).
import http from 'node:http';
import net from 'node:net';

/**
 * One health probe of an instance. Docker's userland proxy accepts TCP connections on a published port even when
 * nothing listens inside the container (it closes them right after), so a bare TCP connect proves nothing:
 *  - `path` set: GET path must answer 2xx/3xx.
 *  - mode 'http' (web services without a health path): GET / must produce any HTTP response, whatever its status;
 *    a reply that is not HTTP at all still shows a live server. A connection closed without a reply fails.
 *  - mode 'tcp' (private services): the connection must stay open (or deliver data) for `holdMs`; one the peer
 *    closes or resets right away fails.
 */
export async function healthy(host: string, port: number, path: string | null, timeoutMs = 5000, mode: 'http' | 'tcp' = 'tcp', holdMs = 500): Promise<boolean> {
  if (path || mode === 'http') return httpProbe(host, port, path ?? '/', !path, timeoutMs);
  return tcpProbe(host, port, timeoutMs, holdMs);
}

function httpProbe(host: string, port: number, path: string, anyStatus: boolean, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok: boolean) => { if (!done) { done = true; resolve(ok); } };
    const req = http.request({ host, port, path, method: 'GET', agent: false, timeout: timeoutMs, headers: { 'user-agent': 'NAV-HealthCheck/1.0', connection: 'close' } }, (res) => {
      const status = res.statusCode ?? 0;
      res.resume();
      req.destroy();
      finish(anyStatus ? status > 0 : status >= 200 && status < 400);
    });
    req.on('timeout', () => { req.destroy(); finish(false); });
    // HPE_* is llhttp failing to parse the reply: something answered, just not in HTTP.
    req.on('error', (err: NodeJS.ErrnoException) => finish(anyStatus && typeof err.code === 'string' && err.code.startsWith('HPE_')));
    req.end();
  });
}

function tcpProbe(host: string, port: number, timeoutMs: number, holdMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    let hold: NodeJS.Timeout | null = null;
    const s = net.connect({ host, port, timeout: timeoutMs });
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      if (hold) clearTimeout(hold);
      s.destroy();
      resolve(ok);
    };
    s.once('connect', () => {
      s.setTimeout(0);
      hold = setTimeout(() => finish(true), holdMs);
    });
    s.once('data', () => finish(true));
    s.once('end', () => finish(false));
    s.once('close', () => finish(false));
    s.once('error', () => finish(false));
    s.once('timeout', () => finish(false));
  });
}
