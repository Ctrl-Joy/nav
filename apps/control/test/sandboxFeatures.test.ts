// Sandbox features without a Docker Engine or database: networks for previews and allow-lists, umask, upload
// ownership, the image cache / mirror, the egress proxy and the preview host / token scheme.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { PassThrough } from 'node:stream';
import { SANDBOX_PLANS } from '@nav/shared';
import {
  ImageCache, SANDBOX_EGRESS_NETWORK, SANDBOX_INTERNAL_NETWORK, execCommand, internalNetworkSpec, mirrorRef, parseStat, pullSandboxImage, registryHost,
  sandboxContainerSpec, sandboxNetwork,
} from '../src/agent/sandbox/docker.ts';
import {
  addressBlocked, clearEgressPolicy, createEgressProxy, hostAllowed, identify, proxyEnv, proxyToken, resolvePublic, setEgressPolicy,
} from '../src/agent/sandbox/egressProxy.ts';
import { EGRESS_CHAIN, INPUT_CHAIN, egressFirewallSteps, upstreamResolvers } from '../src/agent/sandbox/firewall.ts';
import { parsePreviewHost, previewHost, signPreview, verifyPreview } from '../src/lib/sandboxPreview.ts';
import { isSandboxPreviewHost } from '../../edge/src/proxy.ts';
import type { SandboxSpec } from '../src/agent/sandbox/types.ts';

process.env.NAV_MASTER_KEY ??= 'a'.repeat(64);

const spec = (over: Partial<SandboxSpec> = {}): SandboxSpec => ({
  id: 'sbx_test1', workspaceId: 'ws_1', image: 'python:3.13-slim', runtime: 'python', plan: SANDBOX_PLANS[0], env: {}, networkAccess: 'none', ...over,
});

test('networks: none, egress, or internal-only for allow-lists and previews without network', () => {
  assert.equal(sandboxNetwork(spec()), 'none');
  assert.equal(sandboxNetwork(spec({ networkAccess: 'egress' })), SANDBOX_EGRESS_NETWORK);
  assert.equal(sandboxNetwork(spec({ networkAccess: 'egress', allowedHosts: ['registry.npmjs.org'] })), SANDBOX_INTERNAL_NETWORK);
  assert.equal(sandboxNetwork(spec({ ports: [3000] })), SANDBOX_INTERNAL_NETWORK, 'previews need an address the node can reach');
  assert.equal(internalNetworkSpec().Internal, true, 'the internal network has no route out');
  assert.equal(internalNetworkSpec().Options?.['com.docker.network.bridge.enable_icc'], 'false');

  const allow = sandboxContainerSpec(spec({ networkAccess: 'egress', allowedHosts: ['pypi.org'] }), { proxy: { host: '172.31.0.1', port: 3128 } });
  const env = Object.fromEntries(allow.Env!.map((e) => [e.slice(0, e.indexOf('=')), e.slice(e.indexOf('=') + 1)]));
  assert.equal(env.HTTPS_PROXY, `http://sbx_test1:${proxyToken('sbx_test1')}@172.31.0.1:3128`);
  assert.equal(env.NODE_USE_ENV_PROXY, '1');
  assert.ok(!allow.Env!.some((e) => e.includes(process.env.NAV_MASTER_KEY!)), 'the proxy token is derived, never the master key');
  const previewOnly = sandboxContainerSpec(spec({ ports: [3000] }), { proxy: { host: '172.31.0.1', port: 3128 } });
  assert.ok(!previewOnly.Env!.some((e) => e.startsWith('HTTPS_PROXY=')), 'preview-only sandboxes get no way out');
});

test('commands start with umask 022', () => {
  assert.match(execCommand('x', '/workspace', 'touch a')[2], /^umask 022 && /);
});

test('upload ownership: stat output is parsed', () => {
  assert.deepEqual(parseStat('1000 1000 755\n'), { uid: 1000, gid: 1000, mode: 0o755 });
  assert.deepEqual(parseStat('0 0 4755'), { uid: 0, gid: 0, mode: 0o4755 });
  assert.equal(parseStat('garbage'), null);
});

test('firewall: replies to the node are allowed, the internal network reaches only the proxy', () => {
  const steps = egressFirewallSteps({ subnet: '172.30.0.0/16', nodeAddresses: [], resolvers: [], internal: { subnet: '172.31.0.0/16', gateway: '172.31.0.1', proxyPort: 3128 } });
  const args = steps.map((s) => s.args.join(' '));
  const est = args.indexOf(`-w -A ${INPUT_CHAIN} -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN`);
  // ACCEPT, not RETURN: the host's own INPUT rules may end in a REJECT (Oracle Cloud images do).
  const proxy = args.indexOf(`-w -A ${INPUT_CHAIN} -s 172.31.0.0/16 -d 172.31.0.1/32 -p tcp --dport 3128 -j ACCEPT`);
  const drop = args.indexOf(`-w -A ${INPUT_CHAIN} -s 172.31.0.0/16 -j DROP`);
  assert.ok(est >= 0 && est < args.indexOf(`-w -A ${INPUT_CHAIN} -s 172.30.0.0/16 -j DROP`));
  assert.ok(proxy >= 0 && proxy < drop);
});

test('firewall: a link-local cloud resolver stays reachable for DNS, the metadata service does not', () => {
  // Oracle Cloud with systemd-resolved: /etc/resolv.conf names the stub, the real resolver is 169.254.169.254.
  const resolvers = upstreamResolvers('nameserver 127.0.0.53\noptions edns0\n', 'nameserver 169.254.169.254\n');
  assert.deepEqual(resolvers, ['169.254.169.254']);
  assert.deepEqual(upstreamResolvers('nameserver 10.0.0.2\n', 'nameserver 1.1.1.1\n'), ['10.0.0.2'], 'a real resolv.conf wins');
  const args = egressFirewallSteps({ subnet: '172.18.0.0/16', nodeAddresses: [], resolvers }).map((s) => s.args.join(' '));
  for (const proto of ['udp', 'tcp']) {
    const dns = args.indexOf(`-w -A ${EGRESS_CHAIN} -d 169.254.169.254/32 -p ${proto} --dport 53 -j RETURN`);
    assert.ok(dns >= 0, proto);
    // Before every drop that would catch it: the sandbox link-local drop and the build / app bridge drops.
    for (const drop of [`-w -A ${EGRESS_CHAIN} -s 172.18.0.0/16 -d 169.254.0.0/16 -j DROP`, `-w -A ${EGRESS_CHAIN} -i br-+ -d 169.254.0.0/16 -j DROP`, `-w -A ${EGRESS_CHAIN} -i docker0 -d 169.254.0.0/16 -j DROP`]) {
      assert.ok(dns < args.indexOf(drop), drop);
    }
  }
  assert.ok(!args.some((a) => a.includes('169.254.169.254') && !a.includes('--dport 53')), 'only DNS: the metadata service stays blocked');
});

test('image references: Docker Hub detection and mirror rewriting', () => {
  assert.equal(registryHost('python:3.13-slim'), null);
  assert.equal(registryHost('library/python:3'), null);
  assert.equal(registryHost('docker.io/library/python:3'), null);
  assert.equal(registryHost('ghcr.io/acme/app:1'), 'ghcr.io');
  assert.equal(registryHost('registry.example:5000/a'), 'registry.example:5000');
  assert.equal(mirrorRef('python:3.13-slim', 'mirror.gcr.io'), 'mirror.gcr.io/library/python:3.13-slim');
  assert.equal(mirrorRef('acme/tool:1', 'https://hub.internal/'), 'hub.internal/acme/tool:1');
  assert.equal(mirrorRef('ghcr.io/acme/app:1', 'mirror.gcr.io'), null, 'only Docker Hub images go through the mirror');
  assert.equal(mirrorRef('python:3', null), null);
});

/** A fake Engine: `local` is what the node holds (repo@digest), `remote` the registry's digest per reference. */
function engine(opts: { local?: Set<string>; remote?: Record<string, string>; pullEvents?: (ref: string) => { status?: string; error?: string }[] }) {
  const pulled: { ref: string; opts: unknown }[] = [];
  const local = opts.local ?? new Set<string>();
  return {
    pulled,
    local,
    docker: {
      pull: async (ref: string, o: unknown) => { pulled.push({ ref, opts: o }); return new PassThrough(); },
      modem: { followProgress: (_s: unknown, cb: (err: Error | null, res: unknown[]) => void) => cb(null, opts.pullEvents?.(pulled[pulled.length - 1].ref) ?? []) },
      getImage: (ref: string) => ({
        inspect: async () => { if (!local.has(ref)) throw new Error('no such image'); return { RepoDigests: [ref] }; },
        distribution: async () => { const d = opts.remote?.[ref]; if (!d) throw new Error('unavailable'); return { Descriptor: { digest: d } }; },
      }),
    } as never,
  };
}

test('sandbox images: a current local copy is reused without pulling', async () => {
  const d = `sha256:${'1'.repeat(64)}`;
  const e = engine({ local: new Set([`python@${d}`]), remote: { 'python:3.13-slim': d } });
  assert.equal(await pullSandboxImage(e.docker, 'python:3.13-slim', { cache: new ImageCache(), mirror: null }), `python@${d}`);
  assert.equal(e.pulled.length, 0, 'the manifest lookup showed the node is current');
});

test('sandbox images: the mirror is tried first, then the origin; rate limits fall back to the verified digest', async () => {
  const d = `sha256:${'2'.repeat(64)}`;
  const cache = new ImageCache();
  const e = engine({ pullEvents: (ref) => (ref.startsWith('mirror.test/') ? [{ error: 'mirror down' }] : [{ status: `Digest: ${d}` }]) });
  const logs: string[] = [];
  assert.equal(await pullSandboxImage(e.docker, 'python:3.13-slim', { cache, mirror: 'mirror.test', log: (m) => logs.push(m) }), `python@${d}`);
  assert.deepEqual(e.pulled.map((p) => p.ref), ['mirror.test/library/python:3.13-slim', 'python:3.13-slim']);
  assert.match(logs[0], /mirror failed/);

  // Later: the registry rate-limits us; the node still has the digest it verified, so the sandbox starts anyway.
  e.local.add(`python@${d}`);
  const stale = new ImageCache(0);
  stale.set('anon|python:3.13-slim', `python@${d}`);
  const limited = engine({ local: e.local, pullEvents: () => [{ error: 'toomanyrequests: You have reached your pull rate limit' }] });
  assert.equal(await pullSandboxImage(limited.docker, 'python:3.13-slim', { cache: stale, mirror: null, log: () => {} }), `python@${d}`);
  // ...but never across credentials: a digest verified with one credential is not used for anonymous callers.
  const other = new ImageCache(0);
  other.set('cred_1|python:3.13-slim', `python@${d}`);
  await assert.rejects(pullSandboxImage(limited.docker, 'python:3.13-slim', { cache: other, mirror: null, log: () => {} }), /rate limit/);
});

test('sandbox images: private registries are pulled with the credential and never through the mirror', async () => {
  const d = `sha256:${'3'.repeat(64)}`;
  const e = engine({ pullEvents: () => [{ status: `Digest: ${d}` }] });
  const auth = { serveraddress: 'ghcr.io', username: 'u', password: 'p' };
  assert.equal(await pullSandboxImage(e.docker, 'acme/private:1', { auth, authKey: 'cred_1', cache: new ImageCache(), mirror: 'mirror.test' }), `acme/private@${d}`);
  assert.deepEqual(e.pulled, [{ ref: 'acme/private:1', opts: { authconfig: auth } }]);
});

test('egress allow-list matching and private-address refusal', async () => {
  assert.ok(hostAllowed('registry.npmjs.org', ['registry.npmjs.org']));
  assert.ok(hostAllowed('files.pythonhosted.org', ['*.pythonhosted.org']));
  assert.ok(!hostAllowed('pythonhosted.org', ['*.pythonhosted.org']), '*.x does not include x itself');
  assert.ok(!hostAllowed('evilnpmjs.org', ['*.npmjs.org']));
  assert.ok(!hostAllowed('registry.npmjs.org.evil.com', ['registry.npmjs.org']));
  for (const ip of ['10.1.2.3', '127.0.0.1', '169.254.169.254', '192.168.1.1', '::1', 'fd00::1']) assert.ok(addressBlocked(ip), ip);
  assert.ok(!addressBlocked('1.1.1.1'));
  const lookup = (async () => [{ address: '10.0.0.5', family: 4 }]) as never;
  assert.deepEqual(await resolvePublic('internal.example', lookup), { error: 'host resolves to a private address' });
});

test('egress proxy: identifies sandboxes by their token and enforces the allow-list', async () => {
  const good = `Basic ${Buffer.from(`sbx_a:${proxyToken('sbx_a')}`).toString('base64')}`;
  assert.equal(identify(good), 'sbx_a');
  assert.equal(identify(`Basic ${Buffer.from(`sbx_b:${proxyToken('sbx_a')}`).toString('base64')}`), null, "one sandbox's token is not another's");
  assert.equal(identify(undefined), null);
  assert.match(proxyEnv('sbx_a', '10.9.0.1', 3128).HTTP_PROXY, /^http:\/\/sbx_a:[\w-]+@10\.9\.0\.1:3128$/);

  // A real proxy on loopback (names resolve to a public address through the injected lookup).
  const proxy = createEgressProxy({ log: () => {}, lookup: (async () => [{ address: '1.1.1.1', family: 4 }]) as never });
  await new Promise<void>((r) => proxy.listen(0, '127.0.0.1', r));
  const pPort = (proxy.address() as net.AddressInfo).port;
  setEgressPolicy('sbx_a', { allowedHosts: ['allowed.test'], credentials: [] });
  const via = (target: string, auth?: string) => new Promise<{ status: number; body: string }>((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port: pPort, path: target, headers: auth ? { 'proxy-authorization': auth } : {} }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode!, body }));
    });
    r.on('error', reject);
    r.end();
  });
  try {
    assert.equal((await via(`http://allowed.test/x`)).status, 407, 'no token, no egress');
    assert.equal((await via(`http://denied.test/x`, good)).status, 403);
    const tunnel = await new Promise<string>((resolve) => {
      const s = net.connect(pPort, '127.0.0.1', () => s.write(`CONNECT denied.test:443 HTTP/1.1\r\nHost: denied.test:443\r\nProxy-Authorization: ${good}\r\n\r\n`));
      s.once('data', (d) => { resolve(String(d)); s.destroy(); });
    });
    assert.match(tunnel, /^HTTP\/1\.1 403/);
  } finally {
    clearEgressPolicy('sbx_a');
    proxy.close();
  }
});

test('preview hosts and sign-in tokens', () => {
  const id = 'sbx_d4k9x2m7q1v8n3p5ab';
  const host = previewHost(id, 3000, 'apps.example.com');
  assert.equal(host, 'sbx-d4k9x2m7q1v8n3p5ab-3000.apps.example.com');
  assert.deepEqual(parsePreviewHost(`${host}:8443`, 'apps.example.com'), { sandboxId: id, port: 3000 });
  assert.equal(parsePreviewHost('myapp.apps.example.com', 'apps.example.com'), null);
  assert.equal(parsePreviewHost('sbx-abcdef-99999.apps.example.com', 'apps.example.com'), null);
  assert.equal(parsePreviewHost('x.sbx-d4k9x2m7q1v8n3p5ab-3000.apps.example.com', 'apps.example.com'), null, 'one label only');
  assert.ok(isSandboxPreviewHost(host, 'apps.example.com'), 'the edge agrees on what a preview host is');
  assert.ok(!isSandboxPreviewHost('sbx0-api.apps.example.com', 'apps.example.com'));

  const t = signPreview({ sid: id, port: 3000, uid: 'usr_1', kind: 'link' }, 60);
  assert.equal(verifyPreview(t, { sid: id, port: 3000, kind: 'link' })?.uid, 'usr_1');
  assert.equal(verifyPreview(t, { sid: id, port: 3001, kind: 'link' }), null, 'a token is for one port');
  assert.equal(verifyPreview(t, { sid: id, port: 3000, kind: 'cookie' }), null, 'a link is not a cookie');
  assert.equal(verifyPreview(t, { sid: id, port: 3000, kind: 'link' }, Date.now() + 120_000), null, 'links expire');
  const [body] = t.split('.');
  assert.equal(verifyPreview(`${body}.${'x'.repeat(43)}`, { sid: id, port: 3000, kind: 'link' }), null);
});
