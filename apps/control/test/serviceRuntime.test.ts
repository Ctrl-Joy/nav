// Service runtime fixes: container open-file limits, health probes that see through Docker's port proxy, and
// push webhooks / repository polling for deploy hooks.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { containerNofile, isRlimitError, nofileUlimits, parseHardNofile } from '../src/agent/runtime/ulimits.ts';
import { healthy } from '../src/agent/health.ts';
import { headOf, parseHookEvent, SKIP_MARKER } from '../src/lib/pushHooks.ts';

const LIMITS = `Limit                     Soft Limit           Hard Limit           Units
Max cpu time              unlimited            unlimited            seconds
Max open files            1024                 4096                 files
`;

test('nofile: configurable, capped at the host hard limit, inherit means none', () => {
  assert.equal(parseHardNofile(LIMITS), 4096);
  assert.equal(parseHardNofile('Max open files  unlimited  unlimited  files'), null);
  assert.equal(containerNofile(undefined, 65536, null), 65536);
  assert.equal(containerNofile(undefined, 65536, 4096), 4096);
  assert.equal(containerNofile('2048', 65536, 4096), 2048);
  assert.equal(containerNofile('inherit', 65536, 4096), null);
  assert.equal(containerNofile('0', 65536, null), null);
  assert.equal(containerNofile('bogus', 1000, null), 1000);
  assert.deepEqual(nofileUlimits(null), []);
  assert.deepEqual(nofileUlimits(10), [{ Name: 'nofile', Soft: 10, Hard: 10 }]);
  assert.ok(isRlimitError(new Error('OCI runtime create failed: error setting rlimit type 7: operation not permitted')));
  assert.ok(!isRlimitError(new Error('no such image')));
});

function listen(server: net.Server): Promise<number> {
  return new Promise((r) => server.listen(0, '127.0.0.1', () => r((server.address() as net.AddressInfo).port)));
}

test('health: a port that accepts and immediately closes (Docker proxy, nothing listening) is not healthy', async () => {
  const proxy = net.createServer((s) => s.destroy());
  const port = await listen(proxy);
  try {
    assert.equal(await healthy('127.0.0.1', port, null, 2000, 'http'), false);
    assert.equal(await healthy('127.0.0.1', port, null, 2000, 'tcp', 300), false);
    assert.equal(await healthy('127.0.0.1', port, '/healthz', 2000), false);
  } finally {
    proxy.close();
  }
});

test('health: any HTTP status counts on / without a path; a path needs 2xx/3xx', async () => {
  const srv = http.createServer((req, res) => { res.statusCode = req.url === '/ok' ? 200 : 404; res.end('x'); });
  const port = await listen(srv);
  try {
    assert.equal(await healthy('127.0.0.1', port, null, 2000, 'http'), true);
    assert.equal(await healthy('127.0.0.1', port, '/ok', 2000), true);
    assert.equal(await healthy('127.0.0.1', port, '/missing', 2000), false);
  } finally {
    srv.close();
  }
});

test('health: a server that holds the connection (or speaks first) is alive over TCP; non-HTTP replies count for http mode', async () => {
  const sockets: net.Socket[] = [];
  const quiet = net.createServer((s) => { sockets.push(s); });
  const banner = net.createServer((s) => { s.write('+OK ready\r\n'); sockets.push(s); });
  const [qp, bp] = [await listen(quiet), await listen(banner)];
  try {
    assert.equal(await healthy('127.0.0.1', qp, null, 2000, 'tcp', 200), true);
    assert.equal(await healthy('127.0.0.1', bp, null, 2000, 'tcp', 200), true);
    assert.equal(await healthy('127.0.0.1', bp, null, 2000, 'http'), true);
    assert.equal(await healthy('127.0.0.1', 1, null, 1000, 'tcp', 200), false);
  } finally {
    for (const s of sockets) s.destroy();
    quiet.close();
    banner.close();
  }
});

test('push hooks: GitHub, GitLab and Gitea payloads; plain deploy hook calls are untouched', () => {
  assert.deepEqual(parseHookEvent({}, {}), { kind: 'none' });
  assert.deepEqual(parseHookEvent({ 'x-github-event': 'ping' }, {}), { kind: 'ping' });
  assert.deepEqual(parseHookEvent({ 'x-github-event': 'issues' }, {}), { kind: 'ignored', event: 'issues' });

  const sha = 'a'.repeat(40);
  const gh = parseHookEvent({ 'x-github-event': 'push' }, {
    ref: 'refs/heads/main', after: sha, head_commit: { message: 'fix [skip ci]', author: { name: 'A' } },
    commits: [{ added: ['src/a.ts'], modified: ['README.md'], removed: [] }],
  });
  assert.equal(gh.kind, 'push');
  if (gh.kind !== 'push') return;
  assert.equal(gh.branch, 'main');
  assert.equal(gh.sha, sha);
  assert.deepEqual(gh.files, ['src/a.ts', 'README.md']);
  assert.ok(SKIP_MARKER.test(gh.message));

  // GitHub form-encoded: payload=<json>
  const form = parseHookEvent({ 'x-github-event': 'push' }, { payload: JSON.stringify({ ref: 'refs/tags/v1', after: sha }) });
  assert.equal(form.kind === 'push' && form.branch, null);

  const gl = parseHookEvent({ 'x-gitlab-event': 'Push Hook' }, { ref: 'refs/heads/dev', checkout_sha: sha, commits: [{ id: sha, message: 'm', author: { name: 'B' } }] });
  assert.ok(gl.kind === 'push' && gl.provider === 'gitlab' && gl.branch === 'dev' && gl.sha === sha && gl.author === 'B');

  const deleted = parseHookEvent({ 'x-gitea-event': 'push', 'x-github-event': 'push' }, { ref: 'refs/heads/x', after: '0'.repeat(40) });
  assert.ok(deleted.kind === 'push' && deleted.provider === 'gitea' && deleted.deleted && deleted.sha === null);
});

test('polling: picks the branch head out of git ls-remote output', () => {
  const out = `${'1'.repeat(40)}\trefs/heads/main\n${'2'.repeat(40)}\trefs/heads/main-old\n`;
  assert.equal(headOf(out, 'main'), '1'.repeat(40));
  assert.equal(headOf(out, 'main-old'), '2'.repeat(40));
  assert.equal(headOf(out, 'dev'), null);
});
