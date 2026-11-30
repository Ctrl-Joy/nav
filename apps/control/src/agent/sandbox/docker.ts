// Docker sandbox driver: one locked-down container per sandbox. No capabilities, no-new-privileges, a read-only
// root filesystem with writable /workspace and $HOME volumes (plus a small tmpfs for /tmp), memory / CPU / pids
// limits from the plan, and no network unless egress was asked for: then a dedicated bridge where sandboxes cannot
// reach each other, or, for an allow-list of hosts, an internal-only network whose one way out is the node's egress
// proxy. Sandboxes with preview ports and no network get the internal network too (the agent reaches their ports
// from the host; nothing inside reaches out). File operations go through the Engine's archive API, which resolves
// paths inside the container's own root, after a confinement check that keeps them under /workspace.
//
// Commands run as the sandbox's user (the `user` it was created with, else the image's USER). /workspace and $HOME
// belong to that user, uploads keep the owner and mode of the file they replace (new files: the sandbox user, 0644)
// and every command starts with umask 022.
import { randomBytes } from 'node:crypto';
import { PassThrough, Readable } from 'node:stream';
import Docker from 'dockerode';
import tar from 'tar-stream';
import type { SandboxFileEntry } from '@nav/shared';
import { SANDBOX_LIMITS } from '@nav/shared';
import { forbiddenImageReason, imageRepository } from '../../lib/sandboxImages.ts';
import type { RegistryAuth } from '../runtime/types.ts';
import { DEFAULT_PROXY_PORT, clearEgressPolicy, createEgressProxy, listenEgressProxy, proxyEnv, setEgressPolicy, type EgressPolicy } from './egressProxy.ts';
import { applyEgressFirewall } from './firewall.ts';
import { SandboxError } from './errors.ts';
import { PathError, WORKSPACE_MOUNT, containerPath, sandboxSegments } from './paths.ts';
import type { SandboxBox, SandboxDriver, SandboxProcess, SandboxSpec, StartOptions, WriteOptions } from './types.ts';

export const SANDBOX_EGRESS_NETWORK = 'nav-sandbox-egress';
export const SANDBOX_INTERNAL_NETWORK = 'nav-sandbox-internal';
export const SANDBOX_HOME = '/home/sandbox';
const EXEC_DIR = '/tmp/.nav-exec';

export const containerName = (id: string) => `nav-sbx-${id}`;
export const volumeName = (id: string) => `nav-sbx-${id}`;
export const homeVolumeName = (id: string) => `nav-sbx-${id}-home`;

/** The network a sandbox joins: none, the egress bridge, or the internal-only network. */
export function sandboxNetwork(spec: Pick<SandboxSpec, 'networkAccess' | 'ports' | 'allowedHosts'>): 'none' | typeof SANDBOX_EGRESS_NETWORK | typeof SANDBOX_INTERNAL_NETWORK {
  if (spec.networkAccess === 'egress') return spec.allowedHosts?.length ? SANDBOX_INTERNAL_NETWORK : SANDBOX_EGRESS_NETWORK;
  return spec.ports?.length ? SANDBOX_INTERNAL_NETWORK : 'none';
}

export interface ContainerExtras {
  /** The egress proxy on the internal network's gateway, for sandboxes with an allow-list. */
  proxy?: { host: string; port: number } | null;
}

/** The container a sandbox runs in. Pure, so the lock-down can be unit tested without a Docker Engine. */
export function sandboxContainerSpec(spec: SandboxSpec, extras: ContainerExtras = {}): Docker.ContainerCreateOptions {
  const network = sandboxNetwork(spec);
  const proxy = network === SANDBOX_INTERNAL_NETWORK && spec.allowedHosts?.length && extras.proxy ? proxyEnv(spec.id, extras.proxy.host, extras.proxy.port) : {};
  const env = { ...spec.env, ...proxy, HOME: SANDBOX_HOME, NAV_SANDBOX_ID: spec.id };
  return {
    name: containerName(spec.id),
    Image: spec.image,
    ...(spec.user ? { User: spec.user } : {}),
    // Idle keeper process; commands arrive through exec. Overrides the image's entrypoint and command.
    Entrypoint: ['/bin/sh', '-c'],
    Cmd: ['while :; do sleep 3600; done'],
    WorkingDir: WORKSPACE_MOUNT,
    Env: Object.entries(env).map(([k, v]) => `${k}=${v}`),
    Labels: { 'nav.sandbox': spec.id, 'nav.workspace': spec.workspaceId },
    NetworkDisabled: network === 'none',
    HostConfig: {
      NetworkMode: network,
      ReadonlyRootfs: true,
      CapDrop: ['ALL'],
      CapAdd: [],
      SecurityOpt: ['no-new-privileges:true'],
      Privileged: false,
      Init: true,
      Memory: spec.plan.memoryMB * 1024 * 1024,
      MemorySwap: spec.plan.memoryMB * 1024 * 1024,
      NanoCpus: Math.round(spec.plan.cpu * 1e9),
      PidsLimit: spec.plan.pids,
      Ulimits: [{ Name: 'nofile', Soft: 4096, Hard: 4096 }],
      // $HOME is a volume (not tmpfs) so it can survive pause / resume.
      Mounts: [
        { Type: 'volume', Source: volumeName(spec.id), Target: WORKSPACE_MOUNT },
        { Type: 'volume', Source: homeVolumeName(spec.id), Target: SANDBOX_HOME },
      ],
      Tmpfs: { '/tmp': 'rw,nosuid,nodev,size=256m' },
      LogConfig: { Type: 'none', Config: {} },
      RestartPolicy: { Name: 'no' },
      PortBindings: {},
      PublishAllPorts: false,
      IpcMode: 'private',
    },
  };
}

/** The egress network: a plain bridge with inter-container traffic disabled. */
export function egressNetworkSpec(): Docker.NetworkCreateOptions {
  return {
    Name: SANDBOX_EGRESS_NETWORK,
    Driver: 'bridge',
    Internal: false,
    Labels: { 'nav.sandbox-network': '1' },
    Options: { 'com.docker.network.bridge.enable_icc': 'false' },
  };
}

/** The internal network: no route out of the node, no traffic between sandboxes. */
export function internalNetworkSpec(): Docker.NetworkCreateOptions {
  return {
    Name: SANDBOX_INTERNAL_NETWORK,
    Driver: 'bridge',
    Internal: true,
    Labels: { 'nav.sandbox-network': '1' },
    Options: { 'com.docker.network.bridge.enable_icc': 'false' },
  };
}

const SHELL = 'if command -v bash >/dev/null 2>&1; then exec bash -l; else exec sh -l; fi';

/**
 * The exec command line: sets umask 022 (Docker execs otherwise start with 0, making new files world-writable),
 * records its PID (so the whole tree can be killed later), enters the working directory and replaces itself with
 * the user's command. A null command opens a login shell.
 */
export function execCommand(execId: string, cwd: string, command: string | null): string[] {
  return ['/bin/sh', '-c', `umask 022 && mkdir -p ${EXEC_DIR} && echo $$ > "${EXEC_DIR}/$1" && cd -- "$2" && exec /bin/sh -c "$3"`, 'nav-exec', execId, cwd, command ?? SHELL];
}

/** Kills an exec and all its descendants, found through /proc (slim images have no ps or pkill). */
export function killCommand(execId: string): string[] {
  const script = [
    `p=$(cat "${EXEC_DIR}/$1" 2>/dev/null) || exit 0`,
    // /proc/<pid>/stat: "pid (comm) state ppid ...". Children first, so nothing is reparented away mid-walk.
    'kt() { for s in /proc/[0-9]*/stat; do read -r _ _ _ pp _ < "$s" 2>/dev/null || continue; if [ "$pp" = "$1" ]; then c=${s#/proc/}; kt "${c%/stat}"; fi; done; kill -KILL "$1" 2>/dev/null; }',
    'kt "$p"',
    `rm -f "${EXEC_DIR}/$1"`,
  ].join('\n');
  return ['/bin/sh', '-c', script, 'nav-kill', execId];
}

/**
 * Resolves a /workspace path inside the container and prints the real path; exit 2 = missing, 3 = unusable,
 * 4 = it escapes /workspace. 'write' creates missing parents (after checking the deepest existing one).
 */
export function confineCommand(p: string, mode: 'read' | 'write' | 'delete'): string[] {
  const script = `
p=$1; mode=$2
inside() { case "$1/" in ${WORKSPACE_MOUNT}/*) return 0;; *) return 1;; esac; }
d=$(dirname -- "$p")
if [ "$mode" = write ]; then
  a=$d; while [ ! -d "$a" ]; do a=$(dirname -- "$a"); done
  a=$(cd -P -- "$a" 2>/dev/null && pwd -P) || exit 3
  inside "$a" || exit 4
  (umask 022 && mkdir -p -- "$d") 2>/dev/null || exit 3
fi
r=$(cd -P -- "$d" 2>/dev/null && pwd -P) || exit 2
inside "$r" || exit 4
t="$r/$(basename -- "$p")"
if [ "$mode" != write ]; then [ -e "$t" ] || [ -L "$t" ] || exit 2; fi
if [ "$mode" != delete ] && [ -L "$t" ]; then t=$(readlink -f -- "$t") || exit 2; fi
inside "$t" || exit 4
printf '%s' "$t"`;
  return ['/bin/sh', '-c', script, 'nav-confine', p, mode];
}

/** Prints "uid gid mode(octal)" of an existing regular file; exit 2 when there is none, 3 for a directory. */
export function statCommand(p: string): string[] {
  return ['/bin/sh', '-c', 'if [ -d "$1" ]; then exit 3; fi; [ -f "$1" ] || exit 2; stat -c "%u %g %a" -- "$1"', 'nav-stat', p];
}

export function parseStat(out: string): { uid: number; gid: number; mode: number } | null {
  const m = /^(\d+) (\d+) ([0-7]{1,4})\s*$/.exec(out);
  return m ? { uid: Number(m[1]), gid: Number(m[2]), mode: parseInt(m[3], 8) } : null;
}

/** Lists a directory as NUL-separated "type<TAB>size<TAB>mtime<TAB>name" records. */
export function listCommand(dir: string): string[] {
  const script = `cd -P -- "$1" 2>/dev/null || exit 2
for f in * .[!.]* ..?*; do
  [ -e "$f" ] || [ -L "$f" ] || continue
  if [ -L "$f" ]; then t=symlink; elif [ -d "$f" ]; then t=dir; elif [ -f "$f" ]; then t=file; else t=other; fi
  m=$(stat -c '%s %Y' -- "$f" 2>/dev/null || echo '0 0')
  printf '%s\\t%s\\t%s\\t%s\\0' "$t" "\${m% *}" "\${m#* }" "$f"
done`;
  return ['/bin/sh', '-c', script, 'nav-ls', dir];
}

export function parseListing(raw: string, base: string[]): SandboxFileEntry[] {
  const out: SandboxFileEntry[] = [];
  for (const rec of raw.split('\0')) {
    if (!rec) continue;
    const [type, size, mtime, ...rest] = rec.split('\t');
    const name = rest.join('\t');
    if (!name) continue;
    out.push({
      name,
      path: [...base, name].join('/'),
      type: (['file', 'dir', 'symlink'].includes(type) ? type : 'other') as SandboxFileEntry['type'],
      size: type === 'file' ? Number(size) || 0 : 0,
      modifiedAt: new Date((Number(mtime) || 0) * 1000).toISOString(),
    });
    if (out.length >= SANDBOX_LIMITS.maxListEntries) break;
  }
  return out.sort((a, b) => (a.type === 'dir' ? 0 : 1) - (b.type === 'dir' ? 0 : 1) || a.name.localeCompare(b.name));
}

/**
 * Re-tars a `docker cp` archive of a directory so entries are relative to it: `workspace/a.txt` -> `a.txt`.
 * The directory's own entry is dropped, and so is anything outside it.
 */
export function stripTarPrefix(src: Readable, prefix: string): Readable {
  const ex = tar.extract();
  const pack = tar.pack();
  const strip = `${prefix.replace(/^\/+|\/+$/g, '')}/`;
  ex.on('entry', (header, stream, next) => {
    const name = header.name.replace(/^\.\//, '');
    if (!name.startsWith(strip) || name.length === strip.length) {
      stream.on('end', next);
      stream.resume();
      return;
    }
    const entry = pack.entry({ ...header, name: name.slice(strip.length) }, (err) => next(err ?? undefined));
    stream.pipe(entry);
  });
  ex.on('finish', () => pack.finalize());
  ex.on('error', (err) => pack.destroy(err));
  src.on('error', (err) => ex.destroy(err));
  src.pipe(ex);
  return pack as unknown as Readable;
}

interface RunOptions { user?: string; privileged?: boolean }

/** Runs a helper command in the container and collects its output. */
async function run(docker: Docker, container: Docker.Container, cmd: string[], opts: RunOptions = {}): Promise<{ code: number; stdout: string; stderr: string }> {
  const exec = await container.exec({ Cmd: cmd, AttachStdout: true, AttachStderr: true, Tty: false, ...(opts.user ? { User: opts.user } : {}), ...(opts.privileged ? { Privileged: true } : {}) });
  const stream = await exec.start({ hijack: true, stdin: false });
  const out = new PassThrough();
  const err = new PassThrough();
  const o: Buffer[] = [];
  const e: Buffer[] = [];
  out.on('data', (d: Buffer) => o.push(d));
  err.on('data', (d: Buffer) => e.push(d));
  docker.modem.demuxStream(stream, out, err);
  await new Promise<void>((resolve) => { stream.on('end', resolve); stream.on('close', resolve); stream.on('error', () => resolve()); });
  const info = await exec.inspect();
  return { code: info.ExitCode ?? 1, stdout: Buffer.concat(o).toString('utf8'), stderr: Buffer.concat(e).toString('utf8') };
}

class DockerBox implements SandboxBox {
  id: string;
  ref: string;
  uid = 0;
  gid = 0;
  private docker: Docker;
  private container: Docker.Container;
  private procs = new Set<SandboxProcess>();

  constructor(docker: Docker, id: string, ref: string) {
    this.docker = docker;
    this.id = id;
    this.ref = ref;
    this.container = docker.getContainer(ref);
  }

  /** Learns the sandbox user's ids and gives it /workspace and $HOME (they start out owned by root). */
  async init(chown: boolean): Promise<void> {
    const r = await run(this.docker, this.container, ['/bin/sh', '-c', 'id -u; id -g']).catch(() => null);
    const [u, g] = (r?.stdout ?? '').trim().split(/\s+/).map(Number);
    this.uid = Number.isInteger(u) ? u : 0;
    this.gid = Number.isInteger(g) ? g : this.uid;
    if (!chown || this.uid === 0) return;
    // The container has no capabilities, so only a privileged exec (fixed arguments, run by the agent) may chown.
    const c = await run(this.docker, this.container, ['chown', `${this.uid}:${this.gid}`, WORKSPACE_MOUNT, SANDBOX_HOME], { user: '0', privileged: true });
    if (c.code !== 0) throw new Error(`could not give /workspace to uid ${this.uid}: ${c.stderr.trim() || `exit ${c.code}`}`);
  }

  private async confine(rel: string, mode: 'read' | 'write' | 'delete'): Promise<string> {
    const p = containerPath(rel);
    if (p === WORKSPACE_MOUNT) return p;
    const r = await run(this.docker, this.container, confineCommand(p, mode));
    if (r.code === 2) throw new PathError('no such file or directory', 404);
    if (r.code === 4) throw new PathError('path escapes the sandbox', 403);
    const real = r.stdout;
    if (r.code !== 0 || !(real === WORKSPACE_MOUNT || real.startsWith(`${WORKSPACE_MOUNT}/`))) throw new PathError('path cannot be used');
    return real;
  }

  async start(opts: StartOptions): Promise<SandboxProcess> {
    const cwd = await this.confine(opts.cwd, 'read');
    const execId = randomBytes(8).toString('hex');
    const exec = await this.container.exec({
      Cmd: execCommand(execId, cwd, opts.command),
      Env: [...Object.entries(opts.env).map(([k, v]) => `${k}=${v}`), ...(opts.tty ? ['TERM=xterm-256color', `COLUMNS=${opts.cols}`, `LINES=${opts.rows}`] : [])],
      AttachStdin: true, AttachStdout: true, AttachStderr: true, Tty: opts.tty,
    });
    const stream = await exec.start({ hijack: true, stdin: true, Tty: opts.tty } as Docker.ExecStartOptions) as unknown as import('node:stream').Duplex;
    if (opts.tty) await exec.resize({ h: opts.rows, w: opts.cols }).catch(() => {});
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    if (opts.tty) stream.pipe(stdout);
    else this.docker.modem.demuxStream(stream, stdout, stderr);
    const exited = new Promise<number | null>((resolve) => {
      let done = false;
      const finish = async () => {
        if (done) return;
        done = true;
        stdout.end();
        stderr.end();
        resolve((await exec.inspect().catch(() => null))?.ExitCode ?? null);
      };
      stream.on('end', finish);
      stream.on('close', finish);
      stream.on('error', finish);
    });
    const proc: SandboxProcess = {
      tty: opts.tty,
      onStdout: (cb) => { stdout.on('data', cb); },
      onStderr: (cb) => { stderr.on('data', cb); },
      write: (d) => { if (!stream.destroyed) stream.write(d); },
      // Half-close: the command sees EOF on stdin, output keeps flowing.
      end: () => { (stream as unknown as { end(): void }).end(); },
      resize: (cols, rows) => { if (opts.tty) void exec.resize({ h: rows, w: cols }).catch(() => {}); },
      kill: async () => {
        await run(this.docker, this.container, killCommand(execId)).catch(() => {});
        await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
        stream.destroy();
      },
      exited,
    };
    this.procs.add(proc);
    void exited.then(() => this.procs.delete(proc));
    return proc;
  }

  async writeFile(rel: string, data: Buffer, opts: WriteOptions = {}) {
    const segs = sandboxSegments(rel);
    if (!segs.length) throw new PathError('path names the workspace root');
    const real = await this.confine(rel, 'write');
    const st = await run(this.docker, this.container, statCommand(real));
    if (st.code === 3) throw new PathError('path is a directory', 409);
    // Overwriting keeps the file's owner and mode (an edited script stays executable and stays the user's).
    const existing = st.code === 0 ? parseStat(st.stdout) : null;
    const mode = (opts.mode ?? existing?.mode ?? 0o644) & 0o7777;
    const uid = opts.uid ?? existing?.uid ?? this.uid;
    const gid = opts.gid ?? existing?.gid ?? (opts.uid !== undefined ? opts.uid : this.gid);
    const dir = real.slice(0, real.lastIndexOf('/')) || '/';
    const pack = tar.pack();
    // The Engine applies the header's owner and mode as it extracts (it runs outside the container).
    pack.entry({ name: real.slice(real.lastIndexOf('/') + 1), mode, uid, gid, size: data.length }, data);
    pack.finalize();
    await this.container.putArchive(pack as unknown as NodeJS.ReadableStream, { path: dir });
    return { size: data.length, mode, uid, gid };
  }

  async readFile(rel: string): Promise<{ stream: Readable; size: number }> {
    const real = await this.confine(rel, 'read');
    const archive = (await this.container.getArchive({ path: real })) as unknown as Readable;
    return new Promise((resolve, reject) => {
      const ex = tar.extract();
      let found = false;
      ex.on('entry', (header, stream, next) => {
        if (found) { stream.on('end', next); stream.resume(); return; }
        found = true;
        if (header.type !== 'file') {
          stream.resume();
          reject(new PathError('path is not a regular file', 409));
          ex.destroy();
          return;
        }
        const out = new PassThrough();
        stream.pipe(out);
        stream.on('end', next);
        resolve({ stream: out, size: header.size ?? 0 });
      });
      ex.on('finish', () => { if (!found) reject(new PathError('no such file or directory', 404)); });
      ex.on('error', reject);
      archive.on('error', reject);
      archive.pipe(ex);
    });
  }

  async list(rel: string): Promise<SandboxFileEntry[]> {
    const real = await this.confine(rel, 'read');
    const r = await run(this.docker, this.container, listCommand(real));
    if (r.code === 2) throw new PathError('path is not a directory', 409);
    return parseListing(r.stdout, sandboxSegments(rel));
  }

  async remove(rel: string, recursive: boolean): Promise<void> {
    if (!sandboxSegments(rel).length) throw new PathError('refusing to delete the workspace root');
    const real = await this.confine(rel, 'delete');
    const r = await run(this.docker, this.container, recursive ? ['rm', '-rf', '--', real] : ['/bin/sh', '-c', 'if [ -d "$1" ] && [ ! -L "$1" ]; then rmdir -- "$1"; else rm -f -- "$1"; fi', 'nav-rm', real]);
    if (r.code !== 0) throw new PathError(recursive ? r.stderr.trim() || 'could not delete' : 'directory is not empty (pass recursive=1)', 409);
  }

  async archive(): Promise<Readable> {
    return stripTarPrefix((await this.container.getArchive({ path: WORKSPACE_MOUNT })) as unknown as Readable, WORKSPACE_MOUNT.slice(1));
  }

  async restore(src: Readable): Promise<void> {
    await this.container.putArchive(src as unknown as NodeJS.ReadableStream, { path: WORKSPACE_MOUNT });
  }

  async pause(keepHome: boolean): Promise<void> {
    await Promise.all([...this.procs].map((p) => p.kill().catch(() => {})));
    if (!keepHome) await run(this.docker, this.container, ['/bin/sh', '-c', 'rm -rf -- "$1"/* "$1"/.[!.]* "$1"/..?* 2>/dev/null; exit 0', 'nav-wipe', SANDBOX_HOME]).catch(() => {});
    // Stopping ends every process and frees memory and CPU; the volumes stay.
    await this.container.stop({ t: 3 }).catch((err: { statusCode?: number }) => { if (err.statusCode !== 304) throw err; });
  }

  async resume(): Promise<void> {
    await this.container.start().catch((err: { statusCode?: number }) => { if (err.statusCode !== 304) throw err; });
    await this.init(false);
  }

  async portTarget(port: number): Promise<{ host: string; port: number }> {
    const info = await this.container.inspect();
    if (!info.State.Running) throw new SandboxError(409, 'the sandbox is not running');
    const nets = info.NetworkSettings.Networks ?? {};
    const ip = nets[SANDBOX_INTERNAL_NETWORK]?.IPAddress || nets[SANDBOX_EGRESS_NETWORK]?.IPAddress;
    if (!ip) throw new SandboxError(409, 'the sandbox has no network to reach its ports on; create it with `ports` to preview them');
    return { host: ip, port };
  }

  async destroy(): Promise<void> {
    await Promise.all([...this.procs].map((p) => p.kill().catch(() => {})));
    clearEgressPolicy(this.id);
    await this.container.remove({ force: true, v: true }).catch(() => {});
    await this.docker.getVolume(volumeName(this.id)).remove().catch(() => {});
    await this.docker.getVolume(homeVolumeName(this.id)).remove().catch(() => {});
  }
}

// --- Images ----------------------------------------------------------------------------------------------
// A sandbox runs its image pinned to a digest. Pulls are where Docker Hub rate limits bite, so:
//  - the digest a pull (or a manifest lookup) reported is remembered per image reference and credential for
//    NAV_SANDBOX_IMAGE_CACHE_SECONDS (default 600); within that time an image that is still on the node under
//    that digest is reused without asking the registry;
//  - after that, a manifest lookup (a HEAD request, which Docker Hub does not count) tells whether the node's copy
//    is current, and only a changed image is pulled;
//  - when the registry refuses with a rate limit or is unreachable, the last digest this node verified is used;
//  - NAV_SANDBOX_REGISTRY_MIRROR (a pull-through cache such as mirror.gcr.io or your own registry:2) serves
//    Docker Hub images, falling back to Docker Hub itself.
// The node's cache is never trusted on its own: it also holds other tenants' builds and private images, so an
// image is reused only under a digest this node got from the registry with the same credential (or anonymously).

export interface PullOptions {
  auth?: RegistryAuth;
  /** Identifies the credential (its id); anonymous pulls share 'anon'. */
  authKey?: string;
  mirror?: string | null;
  cache?: ImageCache;
  log?: (m: string) => void;
}

export class ImageCache {
  private entries = new Map<string, { pinned: string; at: number }>();
  private ttlMs: number;
  constructor(ttlMs = Number(process.env.NAV_SANDBOX_IMAGE_CACHE_SECONDS ?? 600) * 1000) {
    this.ttlMs = ttlMs;
  }
  get(key: string): { pinned: string; fresh: boolean } | null {
    const e = this.entries.get(key);
    return e ? { pinned: e.pinned, fresh: Date.now() - e.at < this.ttlMs } : null;
  }
  set(key: string, pinned: string): void {
    this.entries.set(key, { pinned, at: Date.now() });
    if (this.entries.size > 2000) this.entries.delete(this.entries.keys().next().value!);
  }
}

const defaultCache = new ImageCache();

/** The registry host of a reference, or null for Docker Hub. */
export function registryHost(ref: string): string | null {
  const first = ref.split('/')[0];
  if (!ref.includes('/') || !(first.includes('.') || first.includes(':') || first === 'localhost')) return null;
  return /^(?:docker\.io|index\.docker\.io|registry-1\.docker\.io)$/i.test(first) ? null : first.toLowerCase();
}

/** A Docker Hub reference rewritten for a pull-through mirror (python:3 -> mirror/library/python:3), else null. */
export function mirrorRef(ref: string, mirror: string | null | undefined): string | null {
  if (!mirror) return null;
  const m = mirror.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  if (registryHost(ref)) return null;
  const path = ref.replace(/^(?:docker\.io|index\.docker\.io|registry-1\.docker\.io)\//i, '');
  return `${m}/${path.includes('/') ? path : `library/${path}`}`;
}

const TRANSIENT = /429|too ?many ?requests|rate.?limit|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|timeout|50[234]/i;

type ImageDocker = Pick<Docker, 'pull' | 'modem'> & Partial<Pick<Docker, 'getImage'>>;

async function pullDigest(docker: ImageDocker, ref: string, auth?: RegistryAuth): Promise<string> {
  const stream = await docker.pull(ref, auth ? { authconfig: auth } : {});
  const events = await new Promise<{ status?: string; error?: string }[]>((resolve, reject) => {
    docker.modem.followProgress(stream, (err: Error | null, res: { status?: string; error?: string }[]) => (err ? reject(err) : resolve(res ?? [])));
  });
  const failed = events.find((e) => e.error);
  if (failed) throw new Error(`could not pull ${ref}: ${failed.error}`);
  const digest = events.map((e) => /^Digest: (sha256:[0-9a-f]{64})$/.exec(e.status ?? '')?.[1]).find(Boolean)
    ?? /@(sha256:[0-9a-f]{64})$/.exec(ref)?.[1];
  if (!digest) throw new Error(`the registry did not report a digest for ${ref}`);
  return `${imageRepository(ref)}@${digest}`;
}

/** Whether the node holds `pinned` (repo@digest) as pulled from that repository. */
async function hasLocal(docker: ImageDocker, pinned: string): Promise<boolean> {
  if (typeof docker.getImage !== 'function') return false;
  const info = await docker.getImage(pinned).inspect().catch(() => null);
  return !!info?.RepoDigests?.includes(pinned);
}

/** The registry's current digest for a reference (manifest HEAD), or null when it cannot tell. */
async function remoteDigest(docker: ImageDocker, ref: string, auth?: RegistryAuth): Promise<string | null> {
  if (typeof docker.getImage !== 'function') return null;
  const info = await docker.getImage(ref).distribution(auth ? { authconfig: auth } as never : undefined).catch(() => null);
  const digest = (info as { Descriptor?: { digest?: string } } | null)?.Descriptor?.digest;
  return digest && /^sha256:[0-9a-f]{64}$/.test(digest) ? `${imageRepository(ref)}@${digest}` : null;
}

/** Resolves a sandbox image to repo@digest, pulling only what the node does not have yet. */
export async function pullSandboxImage(docker: ImageDocker, image: string, opts: PullOptions = {}): Promise<string> {
  const forbidden = forbiddenImageReason(image);
  if (forbidden) throw new Error(forbidden);
  const log = opts.log ?? ((m: string) => console.warn(`[agent] ${m}`));
  const cache = opts.cache ?? defaultCache;
  const key = `${opts.authKey ?? 'anon'}|${image}`;
  const cached = cache.get(key);
  if (cached?.fresh && (await hasLocal(docker, cached.pinned))) return cached.pinned;

  const sources = [...(opts.auth ? [] : [mirrorRef(image, opts.mirror ?? process.env.NAV_SANDBOX_REGISTRY_MIRROR)].filter((r): r is string => !!r)), image];
  let lastError: Error | null = null;
  for (const ref of sources) {
    try {
      const current = await remoteDigest(docker, ref, opts.auth);
      if (current && (await hasLocal(docker, current))) {
        cache.set(key, current);
        return current;
      }
      const pinned = await pullDigest(docker, ref, opts.auth);
      cache.set(key, pinned);
      return pinned;
    } catch (err) {
      lastError = err as Error;
      if (ref !== image) log(`sandbox image mirror failed for ${image} (${lastError.message.split('\n')[0]}); trying the origin registry`);
    }
  }
  if (cached && TRANSIENT.test(lastError?.message ?? '') && (await hasLocal(docker, cached.pinned))) {
    log(`registry unavailable for ${image} (${lastError!.message.split('\n')[0]}); using ${cached.pinned} verified earlier on this node`);
    return cached.pinned;
  }
  throw lastError ?? new Error(`could not pull ${image}`);
}

// --- Driver ----------------------------------------------------------------------------------------------

export interface DockerDriverHooks {
  /** The registry credential for a private image (looked up on the agent; never sent over the wire). */
  registryAuth?: (credentialId: string) => Promise<RegistryAuth | undefined>;
  /** The allow-list and credentials of a sandbox with restricted egress. */
  egressPolicy?: (sandboxId: string) => Promise<EgressPolicy | null>;
}

export function dockerSandboxDriver(docker = new Docker(), hooks: DockerDriverHooks = {}): SandboxDriver {
  let egressFiltered = false;
  let proxy: { host: string; port: number } | null = null;
  let preparing: Promise<void> | null = null;

  async function ensureNetwork(spec: Docker.NetworkCreateOptions) {
    const nets = await docker.listNetworks({ filters: { name: [spec.Name] } });
    let net: Docker.NetworkInspectInfo | undefined = nets.find((n) => n.Name === spec.Name);
    if (!net) {
      await docker.createNetwork(spec).catch(() => {});
      net = await docker.getNetwork(spec.Name).inspect().catch(() => undefined);
    }
    return net?.IPAM?.Config?.find((c: { Subnet?: string }) => c.Subnet && !c.Subnet.includes(':')) as { Subnet?: string; Gateway?: string } | undefined;
  }

  /** Creates the sandbox networks, starts the egress proxy and (re)applies the host firewall rules. */
  async function ensureNetworks(): Promise<void> {
    const egress = await ensureNetwork(egressNetworkSpec());
    const internal = await ensureNetwork(internalNetworkSpec());
    if (!proxy && internal?.Gateway) {
      const port = DEFAULT_PROXY_PORT;
      if (await listenEgressProxy(createEgressProxy(), internal.Gateway, port)) proxy = { host: internal.Gateway, port };
    }
    if (egressFiltered) return;
    if (!egress?.Subnet) return console.warn('[agent] sandbox egress filtering NOT applied: the egress network has no IPv4 subnet');
    egressFiltered = await applyEgressFirewall(egress.Subnet, {
      internal: internal?.Subnet && internal.Gateway ? { subnet: internal.Subnet, gateway: internal.Gateway, proxyPort: proxy?.port ?? DEFAULT_PROXY_PORT } : null,
    });
  }

  const prepareOnce = () => (preparing ??= ensureNetworks().finally(() => { if (!egressFiltered || !proxy) preparing = null; }));

  async function attach(box: DockerBox, id: string, chown: boolean): Promise<void> {
    await box.init(chown);
    const policy = await hooks.egressPolicy?.(id);
    if (policy?.allowedHosts.length) setEgressPolicy(id, policy);
  }

  return {
    name: 'docker',
    isolated: true,
    get egressFiltered() { return egressFiltered; },
    async prepare() {
      await prepareOnce();
    },
    async create(spec) {
      const auth = spec.registryCredentialId ? await hooks.registryAuth?.(spec.registryCredentialId) : undefined;
      if (spec.registryCredentialId && !auth) throw new SandboxError(400, 'the registry credential no longer exists');
      const image = await pullSandboxImage(docker, spec.image, { auth, authKey: spec.registryCredentialId ?? 'anon' });
      const network = sandboxNetwork(spec);
      if (network !== 'none') await prepareOnce();
      if (spec.allowedHosts?.length && !proxy) throw new SandboxError(503, 'the egress proxy is not available on this node, so allowed hosts cannot be enforced');
      await docker.getContainer(containerName(spec.id)).remove({ force: true, v: true }).catch(() => {});
      const container = await docker.createContainer(sandboxContainerSpec({ ...spec, image }, { proxy }));
      const box = new DockerBox(docker, spec.id, container.id);
      try {
        await container.start();
        await attach(box, spec.id, true);
      } catch (err) {
        await box.destroy().catch(() => {});
        throw err;
      }
      return box;
    },
    async adopt(id) {
      const info = await docker.getContainer(containerName(id)).inspect().catch(() => null);
      if (!info) return null;
      const box = new DockerBox(docker, id, info.Id);
      if (info.State.Running) await attach(box, id, false).catch(() => {});
      else {
        const policy = await hooks.egressPolicy?.(id).catch(() => null);
        if (policy?.allowedHosts.length) setEgressPolicy(id, policy);
      }
      return { box, running: info.State.Running };
    },
    async sweep(keep) {
      const containers = await docker.listContainers({ all: true, filters: { label: ['nav.sandbox'] } }).catch(() => []);
      for (const c of containers) {
        const id = c.Labels['nav.sandbox'];
        if (keep.has(id)) continue;
        await docker.getContainer(c.Id).remove({ force: true, v: true }).catch(() => {});
        await docker.getVolume(volumeName(id)).remove().catch(() => {});
        await docker.getVolume(homeVolumeName(id)).remove().catch(() => {});
      }
    },
  };
}
