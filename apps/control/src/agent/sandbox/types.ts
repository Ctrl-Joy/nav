import type { Readable } from 'node:stream';
import type { SandboxFileEntry, SandboxNetworkAccess, SandboxPlan, SandboxRuntime } from '@nav/shared';

export interface SandboxSpec {
  id: string;
  workspaceId: string;
  image: string;
  runtime: SandboxRuntime | null;
  plan: SandboxPlan;
  /** The caller's variables only: platform settings and secrets are never added. */
  env: Record<string, string>;
  networkAccess: SandboxNetworkAccess;
  /** The user commands run as (a name, uid or uid:gid); null keeps the image's USER. */
  user?: string | null;
  /** Workspace registry credential for pulling a private image (the agent looks it up). */
  registryCredentialId?: string | null;
  /** Ports that may be opened as previews; with no network they get an internal-only network. */
  ports?: number[];
  /** Non-empty: egress only to these hosts, through the node's egress proxy. */
  allowedHosts?: string[];
}

/** One command (or interactive shell) running inside a sandbox. */
export interface SandboxProcess {
  tty: boolean;
  onStdout(cb: (chunk: Buffer) => void): void;
  onStderr(cb: (chunk: Buffer) => void): void;
  write(data: Buffer): void;
  end(): void;
  resize(cols: number, rows: number): void;
  /** Kills the command and everything it started. */
  kill(): Promise<void>;
  /** Exit code; null when it was killed by a signal. */
  exited: Promise<number | null>;
}

export interface StartOptions {
  /** Null opens an interactive shell. */
  command: string | null;
  /** Relative to /workspace. */
  cwd: string;
  env: Record<string, string>;
  tty: boolean;
  cols: number;
  rows: number;
}

/**
 * Ownership and mode of an uploaded file. Unset fields keep those of the file being replaced; a new file gets
 * the sandbox user's uid / gid and mode 0644.
 */
export interface WriteOptions { mode?: number; uid?: number; gid?: number }

/** A sandbox's live handle on the node that runs it. */
export interface SandboxBox {
  id: string;
  /** Container id (docker) or the sandbox directory (process). */
  ref: string;
  start(opts: StartOptions): Promise<SandboxProcess>;
  writeFile(rel: string, data: Buffer, opts?: WriteOptions): Promise<{ size: number; mode: number; uid: number; gid: number }>;
  readFile(rel: string): Promise<{ stream: Readable; size: number }>;
  list(rel: string): Promise<SandboxFileEntry[]>;
  remove(rel: string, recursive: boolean): Promise<void>;
  /** Tar of /workspace, entries relative to it. */
  archive(): Promise<Readable>;
  /** Extracts a tar (entries relative to /workspace) into /workspace. */
  restore(tar: Readable): Promise<void>;
  /** Stops every process and frees CPU and memory; /workspace (and $HOME when kept) stay on the node. */
  pause(keepHome: boolean): Promise<void>;
  resume(): Promise<void>;
  /** Where the agent reaches a port the sandbox listens on (on its network, not its loopback). */
  portTarget(port: number): Promise<{ host: string; port: number }>;
  destroy(): Promise<void>;
}

export interface SandboxDriver {
  name: 'process' | 'docker';
  /** False for the process driver: commands run as ordinary host processes. */
  isolated: boolean;
  /** Whether egress sandboxes are kept off private networks and the node by host firewall rules. */
  readonly egressFiltered: boolean;
  /** One-time setup at agent start (docker: the egress networks, their firewall rules and the egress proxy). */
  prepare?(): Promise<void>;
  create(spec: SandboxSpec): Promise<SandboxBox>;
  /** Re-attaches to a sandbox that survived an agent restart; `running` is false for a paused one. */
  adopt?(id: string): Promise<{ box: SandboxBox; running: boolean } | null>;
  /** Removes leftovers of sandboxes this node no longer tracks. */
  sweep?(keep: Set<string>): Promise<void>;
}
