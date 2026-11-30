// Open-file limits for containers. Asking Docker for more than the daemon's own hard limit makes every container
// fail to start ("error setting rlimit type 7"), so the limit is configurable and capped, and a start that still
// hits an rlimit error is retried without any Ulimits (the daemon's default).
//   NAV_CONTAINER_NOFILE=<n>        soft and hard nofile limit for service containers (default 65536)
//   NAV_CONTAINER_NOFILE=inherit|0  set no limit: containers get the Docker daemon's default
import { readFileSync } from 'node:fs';

export const DEFAULT_CONTAINER_NOFILE = 65536;

/** The hard "Max open files" of a /proc/<pid>/limits text; null when absent or unlimited. */
export function parseHardNofile(limits: string): number | null {
  const m = /^Max open files\s+(\S+)\s+(\S+)/m.exec(limits);
  if (!m) return null;
  const hard = Number(m[2]);
  return Number.isFinite(hard) && hard > 0 ? hard : null;
}

function agentHardNofile(): number | null {
  try {
    return parseHardNofile(readFileSync('/proc/self/limits', 'utf8'));
  } catch {
    return null;
  }
}

/**
 * The nofile limit containers ask for: null means "set none". `wanted` defaults to NAV_CONTAINER_NOFILE (else
 * `fallback`); the result never exceeds the agent's own hard limit when that is known.
 */
export function containerNofile(env = process.env.NAV_CONTAINER_NOFILE, fallback = DEFAULT_CONTAINER_NOFILE, hostHard = agentHardNofile()): number | null {
  const raw = (env ?? '').trim().toLowerCase();
  if (raw === 'inherit' || raw === '0' || raw === 'none') return null;
  let n = fallback;
  if (raw) {
    const v = Number(raw);
    if (!Number.isInteger(v) || v < 0) {
      console.warn(`[agent] ignoring invalid NAV_CONTAINER_NOFILE=${env}; using ${fallback}`);
    } else n = v;
  }
  return hostHard !== null ? Math.min(n, hostHard) : n;
}

/** Docker Ulimits for the given nofile limit (empty when none should be set). */
export function nofileUlimits(n: number | null): { Name: string; Soft: number; Hard: number }[] {
  return n === null ? [] : [{ Name: 'nofile', Soft: n, Hard: n }];
}

export const isRlimitError = (err: unknown) => /rlimit/i.test(String((err as Error)?.message ?? err));

let warned = false;
/** Logs (once per process) that containers fell back to the daemon's default open-file limit. */
export function warnRlimitFallback(err: unknown): void {
  if (warned) return;
  warned = true;
  console.warn(`[agent] the Docker host refused the open-file limit (${String((err as Error)?.message ?? err).split('\n')[0]}); starting containers with the daemon's default instead. Set NAV_CONTAINER_NOFILE to a value the host allows (or "inherit") to silence this.`);
}
