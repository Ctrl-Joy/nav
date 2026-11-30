// Repository polling (services.git_poll_seconds): redeploys a service when its branch gets a new head, for
// repositories NAV receives no push webhooks from (no GitHub App, another Git host). Runs on the scheduler.
import { one, q } from '../db/pool.ts';
import { createDeploy } from './deploys.ts';
import { authedUrl, git } from './git.ts';
import { headOf } from './pushHooks.ts';


/** Polls the services that are due; returns how many deploys it started. */
export async function pollRepositories(limit = 50): Promise<number> {
  // Claim the due services first, so a slow remote never makes the next tick poll them again.
  const due = await q(
    `UPDATE services SET last_polled_at = now() WHERE id IN (
       SELECT id FROM services WHERE git_poll_seconds IS NOT NULL AND repo_url IS NOT NULL AND branch IS NOT NULL
         AND NOT suspended AND status <> 'deleting'
         AND (last_polled_at IS NULL OR last_polled_at + make_interval(secs => git_poll_seconds) <= now())
       ORDER BY last_polled_at NULLS FIRST LIMIT $1)
     RETURNING *`,
    [limit],
  );
  let started = 0;
  for (const svc of due) {
    try {
      const url = await authedUrl(svc.repo_url, svc.installation_id ? Number(svc.installation_id) : null);
      const res = await git(['ls-remote', url, `refs/heads/${svc.branch}`], { timeoutMs: 30_000 });
      if (res.code !== 0) {
        console.warn(`[poll] ${svc.slug}: git ls-remote failed: ${res.stderr.split('\n')[0].replace(/x-access-token:[^@]+@/, '')}`);
        continue;
      }
      const sha = headOf(res.stdout, svc.branch);
      if (!sha || sha === svc.last_polled_sha) continue;
      await q('UPDATE services SET last_polled_sha = $2 WHERE id = $1', [svc.id, sha]);
      const latest = await one('SELECT commit_sha FROM deploys WHERE service_id = $1 ORDER BY created_at DESC LIMIT 1', [svc.id]);
      if (latest?.commit_sha && (latest.commit_sha === sha || sha.startsWith(latest.commit_sha))) continue;
      await createDeploy(svc, { trigger: 'poll', commitSha: sha });
      started++;
    } catch (err) {
      console.error(`[poll] ${svc.slug}:`, (err as Error).message);
    }
  }
  return started;
}
