// Wires sandboxes into the agent: picks the sandbox driver matching the node's driver and recovers after a restart.
import { config } from '@nav/shared/config';
import { decrypt } from '@nav/shared/crypto';
import type { SandboxEgressCredential } from '@nav/shared';
import { one, q } from '../../db/pool.ts';
import { dockerSandboxDriver } from './docker.ts';
import type { EgressPolicy } from './egressProxy.ts';
import { SandboxManager } from './manager.ts';
import { processSandboxDriver } from './process.ts';

/** A workspace registry credential, decrypted on the agent (it never travels in a request). */
async function registryAuth(credentialId: string) {
  const c = await one('SELECT registry, username, password_enc FROM registry_credentials WHERE id = $1', [credentialId]);
  return c ? { serveraddress: c.registry, username: c.username, password: decrypt(c.password_enc) } : undefined;
}

/** A sandbox's egress allow-list and the credentials the proxy adds for some of its hosts. */
export async function egressPolicy(sandboxId: string): Promise<EgressPolicy | null> {
  const r = await one('SELECT allowed_hosts, egress_credentials_enc FROM sandboxes WHERE id = $1', [sandboxId]);
  if (!r || !r.allowed_hosts?.length) return null;
  let credentials: SandboxEgressCredential[] = [];
  if (r.egress_credentials_enc) {
    try {
      credentials = JSON.parse(decrypt(r.egress_credentials_enc));
    } catch (err) {
      console.error('[agent] sandbox egress credentials of', sandboxId, 'cannot be read:', (err as Error).message);
    }
  }
  return { allowedHosts: r.allowed_hosts, credentials };
}

export function sandboxManagerFor(driverName: 'process' | 'docker'): SandboxManager {
  if (driverName === 'docker') {
    return new SandboxManager(dockerSandboxDriver(undefined, { registryAuth, egressPolicy }), process.env.NAV_SANDBOXES === '0' ? 'sandboxes are disabled on this node' : null);
  }
  // The process driver gives no isolation at all: only for development unless an operator explicitly opts in.
  const allowed = config.env !== 'production' || process.env.NAV_ALLOW_UNISOLATED_SANDBOXES === '1';
  const reason = process.env.NAV_SANDBOXES === '0'
    ? 'sandboxes are disabled on this node'
    : allowed ? null : 'this node uses the process driver, which cannot isolate sandboxes (set NAV_ALLOW_UNISOLATED_SANDBOXES=1 to allow it anyway)';
  return new SandboxManager(processSandboxDriver({ egressPolicy }), reason);
}

/** Driver setup at agent start (docker: the sandbox networks, their firewall rules and the egress proxy). Never throws. */
export async function prepareSandboxes(mgr: SandboxManager): Promise<void> {
  if (mgr.disabledReason) return;
  await mgr.driver.prepare?.().catch((err) => console.error('[agent] sandbox setup', (err as Error).message));
}

/**
 * After an agent restart: sandboxes whose container survived are adopted (running, or paused: a stopped container
 * keeps its volumes); a process sandbox only survives paused, since its commands died with the agent. Sandboxes
 * caught mid-pause or mid-resume take the state their container is actually in. Anything else is marked failed
 * and leftover files and containers of sandboxes this node no longer tracks are removed.
 */
export async function recoverSandboxes(mgr: SandboxManager, nodeId: string): Promise<void> {
  const rows = await q("SELECT id, status FROM sandboxes WHERE node_id = $1 AND status IN ('starting','running','pausing','paused','resuming','stopping')", [nodeId]);
  const keep = new Set<string>();
  for (const r of rows) {
    const state = await mgr.adopt(r.id).catch(() => null);
    const ok = state === 'running' ? ['running', 'pausing', 'resuming'].includes(r.status) : state === 'paused' ? ['paused', 'pausing', 'resuming'].includes(r.status) : false;
    if (ok) {
      keep.add(r.id);
      if (r.status === 'pausing' || r.status === 'resuming') {
        await q(
          `UPDATE sandboxes SET status = $2, paused_at = CASE WHEN $2 = 'paused' THEN COALESCE(paused_at, now()) ELSE NULL END,
             ttl_remaining_s = CASE WHEN $2 = 'paused' THEN COALESCE(ttl_remaining_s, GREATEST(0, EXTRACT(EPOCH FROM expires_at - now()))::int) ELSE ttl_remaining_s END,
             expires_at = CASE WHEN $2 = 'running' AND paused_at IS NOT NULL THEN now() + make_interval(secs => GREATEST(60, COALESCE(ttl_remaining_s, 60))) ELSE expires_at END
           WHERE id = $1`,
          [r.id, state],
        );
      }
    } else {
      if (state) await mgr.destroy(r.id).catch(() => {});
      await q("UPDATE sandboxes SET status = 'failed', error = 'the node agent restarted', stopped_at = now() WHERE id = $1", [r.id]);
    }
  }
  await mgr.driver.sweep?.(keep).catch((err) => console.error('[agent] sandbox sweep', (err as Error).message));
}
