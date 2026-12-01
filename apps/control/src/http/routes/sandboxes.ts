// Sandboxes: isolated, short-lived environments where code (for example from AI agents) is executed via the API.
//   GET    /sandbox-plans
//   GET    /workspaces/:ws/sandboxes?status=live|all       POST /workspaces/:ws/sandboxes
//   GET    /sandboxes/:id     PATCH /sandboxes/:id {ttlSeconds?, name?}     DELETE /sandboxes/:id
//   GET|PUT /workspaces/:ws/sandbox-images {prefixes}       (the workspace's image allowlist; PUT needs admin)
//   POST   /sandboxes/:id/pause {keepHome}                 POST /sandboxes/:id/resume
//   POST   /sandboxes/:id/exec                             (streaming: WS /sandboxes/:id/exec/stream, see http/sandboxRelay.ts)
//   PUT    /sandboxes/:id/files?path=&mode=&uid=&gid=      GET|DELETE /sandboxes/:id/files?path=    GET /sandboxes/:id/ls?path=
//   GET    /sandboxes/:id/previews                         POST /sandboxes/:id/previews {port} (sign-in link, see lib/sandboxPreview.ts)
//   POST   /sandboxes/:id/snapshots                        GET /workspaces/:ws/sandbox-snapshots
//   GET    /sandbox-snapshots/:id                          DELETE /sandbox-snapshots/:id
// Viewers can list and inspect; developers create, run commands, move files and snapshot. Every exec is audited
// with its command and exit code (never its output).
import { Readable } from 'node:stream';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { id } from '@nav/shared/ids';
import { encrypt } from '@nav/shared/crypto';
import { SANDBOX_IMAGES, SANDBOX_LIMITS, SANDBOX_PLANS, SANDBOX_TOOL_IMAGES, type Role, type SandboxExecResult } from '@nav/shared';
import { one, q, tx, type Row } from '../../db/pool.ts';
import { HttpError, badRequest, conflict, notFound } from '../../lib/core.ts';
import {
  LIVE, PRESENT, agentError, agentFetch, agentJson, deleteSnapshotArchive, nodeOf, placeSandbox, redactCommand, sandboxOut, sandboxSnapshotOut, teardownSandbox,
  type AgentNode,
} from '../../lib/sandboxes.ts';
import {
  DEFAULT_SANDBOX_IMAGES, imagePrefixError, sandboxImageError, sandboxImagePrefixes, workspaceImagePrefixes, workspaceImagesEnabled,
} from '../../lib/sandboxImages.ts';
import { registryHost } from '../../agent/sandbox/docker.ts';
import { HOST_PATTERN } from '../../agent/sandbox/egressProxy.ts';
import { COOKIE_TTL_S, LINK_TTL_S, PREVIEW_AUTH_PATH, previewUrl, signPreview } from '../../lib/sandboxPreview.ts';
import { requireUser, workspaceRole } from '../auth.ts';
import { writeAudit } from './audit.ts';

const EnvKey = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'env var names are letters, digits and _').max(128);
const Env = z.record(EnvKey, z.string().max(32 * 1024)).refine((e) => Object.keys(e).length <= SANDBOX_LIMITS.maxEnvVars, `at most ${SANDBOX_LIMITS.maxEnvVars} env vars`);
// Images are references like python:3.13-slim or ghcr.io/org/img@sha256:...; no flags, spaces or shell syntax.
// Accepted: the platform defaults and operator-allowlisted repositories (NAV_SANDBOX_IMAGES), or any image on the
// registry of a workspace registry credential passed with it; never NAV build images or bare image IDs (checked
// in the create handler).

const HostPattern = z.string().trim().toLowerCase().max(253).regex(HOST_PATTERN, 'hosts are names like registry.npmjs.org or *.pypi.org');
const EgressCredential = z.object({
  host: HostPattern,
  header: z.string().regex(/^[A-Za-z0-9-]{1,64}$/, 'header must be a header name').refine((h) => !['host', 'content-length', 'transfer-encoding', 'connection'].includes(h.toLowerCase()), 'that header cannot be set'),
  value: z.string().min(1).max(8192).refine((v) => !/[\r\n]/.test(v), 'value may not contain line breaks'),
});

const CreateBody = z.object({
  name: z.string().trim().min(1).max(64).optional(),
  runtime: z.enum(['node', 'python', 'bash']).optional(),
  // Without the allowlist check (done below, where a registry credential can widen it).
  image: z.string().trim().max(255).regex(/^[a-z0-9][a-z0-9._\-/:@]*$/i, 'not a valid image reference').optional(),
  /** Run commands as this user: a name from the image, a uid, or uid:gid. */
  user: z.string().regex(/^(?:[a-z_][a-z0-9_-]{0,31}|\d{1,10})(?::(?:[a-z_][a-z0-9_-]{0,31}|\d{1,10}))?$/, 'user is a name, uid or uid:gid').optional(),
  /** Pull a private image with this workspace registry credential. */
  registryCredentialId: z.string().max(64).optional(),
  /** Ports that can be opened as private previews. */
  ports: z.array(z.number().int().min(1).max(65535)).max(SANDBOX_LIMITS.maxPreviewPorts).default([]),
  /** Egress only to these hosts (implies networkAccess: egress). */
  allowedHosts: z.array(HostPattern).max(SANDBOX_LIMITS.maxAllowedHosts).default([]),
  /** Headers the egress proxy adds to requests to these hosts; the sandbox never sees the values. */
  egressCredentials: z.array(EgressCredential).max(SANDBOX_LIMITS.maxEgressCredentials).default([]),
  plan: z.string().default('small'),
  ttlSeconds: z.number().int().min(SANDBOX_LIMITS.minTtlSeconds).max(SANDBOX_LIMITS.maxTtlSeconds).default(SANDBOX_LIMITS.defaultTtlSeconds),
  env: Env.default({}),
  networkAccess: z.enum(['none', 'egress']).default('none'),
  snapshotId: z.string().max(64).optional(),
});

const ExecBody = z.object({
  command: z.string().min(1).refine((c) => Buffer.byteLength(c) <= SANDBOX_LIMITS.maxCommandBytes, 'command is too long'),
  cwd: z.string().max(4096).default(''),
  env: Env.default({}),
  timeoutSeconds: z.number().int().min(1).max(SANDBOX_LIMITS.maxExecTimeoutSeconds).default(SANDBOX_LIMITS.defaultExecTimeoutSeconds),
  stdin: z.string().refine((s) => Buffer.byteLength(s) <= SANDBOX_LIMITS.maxStdinBytes, 'stdin is too large').nullable().optional(),
});

const PathQuery = z.object({ path: z.string().max(4096).default('') });

/** Loads a sandbox and checks the caller's role in its workspace; 404 hides other workspaces' sandboxes. */
async function sandboxFor(req: FastifyRequest, min: Role = 'viewer'): Promise<Row> {
  const sb = await one('SELECT * FROM sandboxes WHERE id = $1', [(req.params as { id: string }).id]);
  if (!sb) throw notFound('sandbox');
  await workspaceRole(req, sb.workspace_id, min).catch((err) => { throw err.status === 403 ? err : notFound('sandbox'); });
  return sb;
}

/** A sandbox that can take commands now, and the node that runs it. Past its TTL it is torn down on the spot. */
export async function liveSandbox(sb: Row): Promise<AgentNode> {
  if (sb.status === 'running' && new Date(sb.expires_at).getTime() <= Date.now()) {
    await teardownSandbox(sb, 'expired');
    throw new HttpError(409, 'sandbox_expired', 'the sandbox has expired');
  }
  if (sb.status === 'paused') throw new HttpError(409, 'sandbox_paused', 'the sandbox is paused; resume it first (POST /sandboxes/:id/resume)');
  if (sb.status !== 'running') throw new HttpError(409, 'sandbox_not_running', `the sandbox is ${sb.status}`);
  const node = await nodeOf(sb);
  if (!node) throw new HttpError(409, 'sandbox_not_running', 'the node running this sandbox is gone');
  return node;
}

export async function sandboxRoutes(app: FastifyInstance) {
  // File uploads are raw bytes. JSON-typed uploads were already parsed by the app's JSON parser: use its raw body.
  app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: SANDBOX_LIMITS.maxFileBytes }, (_req, body, done) => done(null, body));

  app.get('/sandbox-plans', async () => ({ plans: SANDBOX_PLANS, images: SANDBOX_IMAGES, toolImages: SANDBOX_TOOL_IMAGES, limits: SANDBOX_LIMITS }));

  // The workspace's own image allowlist: repository prefixes ("python", "ghcr.io/acme/") on top of the defaults.
  const imagesView = async (ws: string) => ({
    enabled: workspaceImagesEnabled(),
    defaults: DEFAULT_SANDBOX_IMAGES(),
    operatorPrefixes: sandboxImagePrefixes(),
    prefixes: (await one<{ sandbox_image_prefixes: string[] }>('SELECT sandbox_image_prefixes FROM workspaces WHERE id = $1', [ws]))?.sandbox_image_prefixes ?? [],
  });

  app.get('/workspaces/:ws/sandbox-images', async (req) => {
    const { ws } = req.params as { ws: string };
    await workspaceRole(req, ws);
    return imagesView(ws);
  });

  app.put('/workspaces/:ws/sandbox-images', async (req) => {
    const { ws } = req.params as { ws: string };
    await workspaceRole(req, ws, 'admin');
    if (!workspaceImagesEnabled()) throw new HttpError(403, 'workspace_images_disabled', 'this platform only allows sandbox images set by its operator (NAV_SANDBOX_IMAGES)');
    const { prefixes } = z.object({ prefixes: z.array(z.string().trim().min(1).max(255)).max(100) }).parse(req.body ?? {});
    for (const p of prefixes) {
      const err = imagePrefixError(p);
      if (err) throw badRequest(`${p}: ${err}`);
    }
    await q('UPDATE workspaces SET sandbox_image_prefixes = $2 WHERE id = $1', [ws, [...new Set(prefixes.map((p) => p.toLowerCase()))]]);
    return imagesView(ws);
  });

  app.get('/workspaces/:ws/sandboxes', async (req) => {
    const { ws } = req.params as { ws: string };
    await workspaceRole(req, ws);
    const { status } = z.object({ status: z.enum(['live', 'all']).default('all') }).parse(req.query);
    const rows = await q(
      `SELECT * FROM sandboxes WHERE workspace_id = $1 AND ($2 = 'all' OR status = ANY($3)) ORDER BY created_at DESC LIMIT 200`,
      [ws, status, LIVE],
    );
    return { items: rows.map(sandboxOut) };
  });

  app.post('/workspaces/:ws/sandboxes', async (req, reply) => {
    const { ws } = req.params as { ws: string };
    await workspaceRole(req, ws, 'developer');
    const user = requireUser(req);
    const body = CreateBody.parse(req.body);
    const plan = SANDBOX_PLANS.find((p) => p.id === body.plan);
    const allowedHosts = [...new Set(body.allowedHosts)];
    const ports = [...new Set(body.ports)].sort((a, b) => a - b);
    // An allow-list is limited egress: allowedHosts always means networkAccess 'egress', whatever was sent with it.
    const networkAccess = allowedHosts.length ? 'egress' : body.networkAccess;
    if (body.egressCredentials.length && !allowedHosts.length) throw badRequest('egressCredentials need allowedHosts (credentials are added by the egress proxy)');
    for (const c of body.egressCredentials) {
      if (!allowedHosts.some((p) => (p.startsWith('*.') ? c.host.endsWith(p.slice(1)) : c.host === p))) throw badRequest(`egress credential host ${c.host} is not in allowedHosts`);
    }
    if (!plan) throw badRequest(`unknown plan; one of ${SANDBOX_PLANS.map((p) => p.id).join(', ')}`);

    let snapshot: Row | null = null;
    if (body.snapshotId) {
      snapshot = await one('SELECT * FROM sandbox_snapshots WHERE id = $1 AND workspace_id = $2', [body.snapshotId, ws]);
      if (!snapshot) throw notFound('snapshot');
      if (snapshot.status !== 'completed' || !snapshot.store) throw badRequest(`snapshot is ${snapshot.status}`);
    }
    const runtime = body.runtime ?? (body.image ? null : snapshot?.runtime ?? 'bash');
    const image = body.image ?? snapshot?.image ?? SANDBOX_IMAGES[runtime as keyof typeof SANDBOX_IMAGES];
    let credential: Row | null = null;
    if (body.registryCredentialId) {
      credential = await one('SELECT id, registry FROM registry_credentials WHERE id = $1 AND workspace_id = $2', [body.registryCredentialId, ws]);
      if (!credential) throw badRequest('unknown registry credential');
    }
    // A workspace's own registry credential admits that registry's images (private ones included); the node then
    // pulls them with the credential and only reuses its copy under a digest it got with that same credential.
    const credHost = credential ? registryHost(`${String(credential.registry).replace(/^https?:\/\//, '').replace(/\/+$/, '')}/x`) : null;
    const viaCredential = !!credential && registryHost(image) === credHost;
    const imageError = viaCredential ? null : sandboxImageError(image, [...sandboxImagePrefixes(), ...(await workspaceImagePrefixes(ws))]);
    if (credential && !viaCredential) throw badRequest(`the image is not on the credential's registry (${credential.registry})`);
    if (imageError) throw badRequest(imageError);

    const node = await placeSandbox();
    if (!node) throw new HttpError(503, 'no_capacity', 'no node is available to run sandboxes');
    const sandboxId = id('sbx');
    // The limit check and the insert happen under a per-workspace lock, so concurrent creates cannot overshoot.
    const row = await tx(async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(77020, hashtext($1))', [ws]);
      const { rows: [lim] } = await c.query(
        `SELECT COALESCE(w.sandbox_limit, $2) AS max, (SELECT count(*)::int FROM sandboxes s WHERE s.workspace_id = w.id AND s.status = ANY($3)) AS live
         FROM workspaces w WHERE w.id = $1`,
        [ws, SANDBOX_LIMITS.maxPerWorkspace, LIVE],
      );
      if (lim.live >= lim.max) throw new HttpError(429, 'sandbox_limit', `this workspace already has ${lim.live} live sandboxes (limit ${lim.max}); delete or pause one first`);
      const creds = body.egressCredentials.length ? encrypt(JSON.stringify(body.egressCredentials)) : null;
      const { rows } = await c.query(
        `INSERT INTO sandboxes (id, workspace_id, name, runtime, image, plan, network_access, node_id, env_keys, from_snapshot_id, ttl_seconds, expires_at, created_by,
           run_as, registry_credential_id, ports, allowed_hosts, egress_credentials_enc, egress_credential_hosts)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::int, now() + make_interval(secs => $11::int), $12, $13,$14,$15,$16,$17,$18) RETURNING *`,
        [sandboxId, ws, body.name ?? null, runtime, image, plan.id, networkAccess, node.id, Object.keys(body.env), snapshot?.id ?? null, body.ttlSeconds, user.id,
          body.user ?? null, credential?.id ?? null, ports, allowedHosts, creds, [...new Set(body.egressCredentials.map((x) => x.host))]],
      );
      return rows[0];
    });

    const res = await agentFetch(node, 'POST', '/sandboxes', {
      json: {
        spec: { id: sandboxId, workspaceId: ws, image, runtime, plan, env: body.env, networkAccess, user: body.user ?? null, registryCredentialId: credential?.id ?? null, ports, allowedHosts },
        snapshot: snapshot?.store ?? null,
      },
      timeoutMs: 10 * 60_000,
    }).catch((err: Error) => err);
    if (res instanceof Error || !res.ok) {
      const err = res instanceof Error ? res : await agentError(res);
      await q("UPDATE sandboxes SET status = 'failed', error = $2, stopped_at = now() WHERE id = $1", [sandboxId, err.message.slice(0, 500)]);
      throw err instanceof HttpError && err.status !== 404 ? err : new HttpError(502, 'sandbox_failed', `the sandbox could not be started: ${err.message}`);
    }
    const started = (await res.json()) as { driver: string; egressFiltered?: boolean };
    const live = await one("UPDATE sandboxes SET status = 'running', driver = $2, egress_filtered = $3 WHERE id = $1 AND status = 'starting' RETURNING *", [sandboxId, started.driver, started.egressFiltered === true]);
    return reply.status(201).send(sandboxOut(live ?? row));
  });

  app.get('/sandboxes/:id', async (req) => sandboxOut(await sandboxFor(req)));

  // Extend (or shorten) a sandbox's life: ttlSeconds from now. For a paused sandbox it is the time it gets once
  // resumed (its clock is stopped). The name can be changed too.
  app.patch('/sandboxes/:id', async (req) => {
    const sb = await sandboxFor(req, 'developer');
    const body = z.object({
      ttlSeconds: z.number().int().min(SANDBOX_LIMITS.minTtlSeconds).max(SANDBOX_LIMITS.maxTtlSeconds).optional(),
      name: z.string().trim().min(1).max(64).nullable().optional(),
    }).parse(req.body ?? {});
    if (body.ttlSeconds === undefined && body.name === undefined) throw badRequest('nothing to change: send ttlSeconds and / or name');
    if (body.ttlSeconds !== undefined && !['running', 'paused'].includes(sb.status)) {
      throw new HttpError(409, 'sandbox_not_running', `the sandbox is ${sb.status}; only running or paused sandboxes can be extended`);
    }
    const row = await one(
      `UPDATE sandboxes SET
         name = CASE WHEN $4 THEN $5 ELSE name END,
         ttl_seconds = COALESCE($2::int, ttl_seconds),
         expires_at = CASE WHEN $2::int IS NOT NULL AND status = 'running' THEN now() + make_interval(secs => $2::int) ELSE expires_at END,
         ttl_remaining_s = CASE WHEN $2::int IS NOT NULL AND status = 'paused' THEN $2::int ELSE ttl_remaining_s END
       WHERE id = $1 AND ($2::int IS NULL OR status = ANY($3)) RETURNING *`,
      [sb.id, body.ttlSeconds ?? null, ['running', 'paused'], body.name !== undefined, body.name ?? null],
    );
    if (!row) throw new HttpError(409, 'sandbox_not_running', 'the sandbox changed state; try again');
    return sandboxOut(row);
  });

  app.delete('/sandboxes/:id', async (req, reply) => {
    const sb = await sandboxFor(req, 'developer');
    if (PRESENT.includes(sb.status) || sb.status === 'failed') await teardownSandbox(sb, 'stopped');
    return reply.status(204).send();
  });

  // Pause: every process stops and CPU and memory are freed; /workspace (and $HOME unless keepHome is false) stay on
  // the node, and so does the sandbox's TTL (its clock stops). Paused sandboxes do not count as live.
  app.post('/sandboxes/:id/pause', async (req) => {
    const sb = await sandboxFor(req, 'developer');
    const body = z.object({ keepHome: z.boolean().default(true) }).parse(req.body ?? {});
    if (sb.status === 'paused') return sandboxOut(sb);
    const node = await liveSandbox(sb);
    const paused = await one<{ n: number }>("SELECT count(*)::int AS n FROM sandboxes WHERE workspace_id = $1 AND status IN ('pausing','paused')", [sb.workspace_id]);
    if ((paused?.n ?? 0) >= SANDBOX_LIMITS.maxPausedPerWorkspace) throw new HttpError(429, 'sandbox_limit', `this workspace already has ${paused!.n} paused sandboxes (limit ${SANDBOX_LIMITS.maxPausedPerWorkspace}); delete one first`);
    const claimed = await one("UPDATE sandboxes SET status = 'pausing' WHERE id = $1 AND status = 'running' RETURNING *", [sb.id]);
    if (!claimed) throw new HttpError(409, 'sandbox_not_running', 'the sandbox changed state; try again');
    try {
      await agentJson(node, 'POST', `/sandboxes/${sb.id}/pause`, { json: { keepHome: body.keepHome }, timeoutMs: 60_000 });
    } catch (err) {
      await q("UPDATE sandboxes SET status = 'running' WHERE id = $1 AND status = 'pausing'", [sb.id]);
      throw err;
    }
    const row = await one(
      `UPDATE sandboxes SET status = 'paused', paused_at = now(), keep_home = $2,
         ttl_remaining_s = GREATEST(0, EXTRACT(EPOCH FROM expires_at - now()))::int WHERE id = $1 AND status = 'pausing' RETURNING *`,
      [sb.id, body.keepHome],
    );
    return sandboxOut(row ?? claimed);
  });

  // Resume on the same node (the files are there). It counts against the live limit again, and the TTL clock
  // restarts with what was left of it (at least a minute).
  app.post('/sandboxes/:id/resume', async (req) => {
    const sb = await sandboxFor(req, 'developer');
    if (sb.status === 'running') return sandboxOut(sb);
    if (sb.status !== 'paused') throw new HttpError(409, 'sandbox_not_paused', `the sandbox is ${sb.status}`);
    const node = await nodeOf(sb);
    if (!node) throw new HttpError(409, 'sandbox_not_running', "the node that held this sandbox is gone; start a new one from a snapshot");
    const claimed = await tx(async (c) => {
      await c.query('SELECT pg_advisory_xact_lock(77020, hashtext($1))', [sb.workspace_id]);
      const { rows: [lim] } = await c.query(
        `SELECT COALESCE(w.sandbox_limit, $2) AS max, (SELECT count(*)::int FROM sandboxes s WHERE s.workspace_id = w.id AND s.status = ANY($3)) AS live
         FROM workspaces w WHERE w.id = $1`,
        [sb.workspace_id, SANDBOX_LIMITS.maxPerWorkspace, LIVE],
      );
      if (lim.live >= lim.max) throw new HttpError(429, 'sandbox_limit', `this workspace already has ${lim.live} live sandboxes (limit ${lim.max}); delete or pause one first`);
      const { rows } = await c.query("UPDATE sandboxes SET status = 'resuming' WHERE id = $1 AND status = 'paused' RETURNING *", [sb.id]);
      return rows[0] ?? null;
    });
    if (!claimed) throw new HttpError(409, 'sandbox_not_paused', 'the sandbox changed state; try again');
    try {
      await agentJson(node, 'POST', `/sandboxes/${sb.id}/resume`, { timeoutMs: 120_000 });
    } catch (err) {
      await q("UPDATE sandboxes SET status = 'paused' WHERE id = $1 AND status = 'resuming'", [sb.id]);
      throw err;
    }
    const row = await one(
      `UPDATE sandboxes SET status = 'running', paused_at = NULL,
         expires_at = now() + make_interval(secs => GREATEST(60, COALESCE(ttl_remaining_s, ttl_seconds))), ttl_remaining_s = NULL
       WHERE id = $1 AND status = 'resuming' RETURNING *`,
      [sb.id],
    );
    return sandboxOut(row ?? claimed);
  });

  // Previews of ports the sandbox listens on. POST returns a short-lived sign-in link for a browser; code can call
  // the preview URL directly with an API key (Authorization: Bearer nav_...).
  app.get('/sandboxes/:id/previews', async (req) => {
    const sb = await sandboxFor(req, 'developer');
    return { items: (sb.ports ?? []).map((port: number) => ({ port, url: previewUrl(sb.id, port) })) };
  });

  app.post('/sandboxes/:id/previews', async (req, reply) => {
    const sb = await sandboxFor(req, 'developer');
    const { port } = z.object({ port: z.number().int().min(1).max(65535) }).parse(req.body ?? {});
    if (!(sb.ports ?? []).includes(port)) throw badRequest(`port ${port} is not one of this sandbox's preview ports (${(sb.ports ?? []).join(', ') || 'none'}); create the sandbox with ports: [${port}]`);
    await liveSandbox(sb);
    const token = signPreview({ sid: sb.id, port, uid: requireUser(req).id, kind: 'link' }, LINK_TTL_S);
    const url = previewUrl(sb.id, port);
    return reply.status(201).send({
      port, url, signInUrl: `${url}${PREVIEW_AUTH_PATH}?token=${encodeURIComponent(token)}`,
      signInExpiresAt: new Date(Date.now() + LINK_TTL_S * 1000).toISOString(), sessionSeconds: COOKIE_TTL_S,
    });
  });

  app.post('/sandboxes/:id/exec', async (req) => {
    const sb = await sandboxFor(req, 'developer');
    const body = ExecBody.parse(req.body);
    const node = await liveSandbox(sb);
    await q('UPDATE sandboxes SET exec_count = exec_count + 1, last_exec_at = now() WHERE id = $1', [sb.id]);
    let result: SandboxExecResult | null = null;
    try {
      result = await agentJson<SandboxExecResult>(node, 'POST', `/sandboxes/${sb.id}/exec`, { json: body, timeoutMs: (body.timeoutSeconds + 30) * 1000 });
      return result;
    } finally {
      req.auditSkip = true;
      const user = requireUser(req);
      await writeAudit({
        workspaceId: sb.workspace_id, actorId: user.id, actorEmail: user.email, actorKind: req.authKind ?? 'session', action: 'sandbox.exec',
        targetType: 'sandboxes', targetId: sb.id, ip: req.ip, userAgent: String(req.headers['user-agent'] ?? ''),
        data: { command: redactCommand(body.command).slice(0, 4096), cwd: body.cwd || null, exitCode: result?.exitCode ?? null, timedOut: result?.timedOut ?? false, failed: result === null, mode: 'sync' },
      });
    }
  });

  app.put('/sandboxes/:id/files', { bodyLimit: SANDBOX_LIMITS.maxFileBytes }, async (req) => {
    const sb = await sandboxFor(req, 'developer');
    // Without mode / uid / gid an overwrite keeps the file's own, and a new file belongs to the sandbox user.
    const numericId = z.string().regex(/^\d{1,10}$/, 'must be a numeric id').optional();
    const { path, mode, uid, gid } = PathQuery.extend({ mode: z.string().regex(/^[0-7]{3,4}$/).optional(), uid: numericId, gid: numericId }).parse(req.query);
    if (!path) throw badRequest('path is required');
    const node = await liveSandbox(sb);
    const data = Buffer.isBuffer(req.body) ? req.body : ((req as unknown as { rawBody?: Buffer }).rawBody ?? Buffer.alloc(0));
    const query: Record<string, string> = { path };
    if (mode) query.mode = mode;
    if (uid) query.uid = uid;
    if (gid) query.gid = gid;
    return agentJson<{ size: number; mode: number; uid: number; gid: number }>(node, 'PUT', `/sandboxes/${sb.id}/files`, { body: data, query, timeoutMs: 5 * 60_000 });
  });

  app.get('/sandboxes/:id/files', async (req, reply: FastifyReply) => {
    const sb = await sandboxFor(req, 'developer');
    const { path } = PathQuery.parse(req.query);
    if (!path) throw badRequest('path is required');
    const node = await liveSandbox(sb);
    const res = await agentFetch(node, 'GET', `/sandboxes/${sb.id}/files`, { query: { path }, timeoutMs: 5 * 60_000 });
    if (!res.ok || !res.body) throw await agentError(res);
    const name = path.split('/').filter(Boolean).pop() ?? 'file';
    reply.header('content-disposition', `attachment; filename="${name.replace(/[^\w.-]/g, '_')}"`);
    const len = res.headers.get('content-length');
    if (len) reply.header('content-length', len);
    return reply.type('application/octet-stream').send(Readable.fromWeb(res.body as never));
  });

  app.delete('/sandboxes/:id/files', async (req, reply) => {
    const sb = await sandboxFor(req, 'developer');
    const { path, recursive } = PathQuery.extend({ recursive: z.enum(['0', '1', 'true', 'false']).optional() }).parse(req.query);
    if (!path) throw badRequest('path is required');
    const node = await liveSandbox(sb);
    await agentJson(node, 'DELETE', `/sandboxes/${sb.id}/files`, { query: { path, recursive: recursive === '1' || recursive === 'true' ? '1' : '0' } });
    return reply.status(204).send();
  });

  app.get('/sandboxes/:id/ls', async (req) => {
    const sb = await sandboxFor(req, 'developer');
    const { path } = PathQuery.parse(req.query);
    const node = await liveSandbox(sb);
    return agentJson(node, 'GET', `/sandboxes/${sb.id}/ls`, { query: { path } });
  });

  app.post('/sandboxes/:id/snapshots', async (req, reply) => {
    const sb = await sandboxFor(req, 'developer');
    const body = z.object({ name: z.string().trim().min(1).max(64).optional() }).parse(req.body ?? {});
    const node = await liveSandbox(sb);
    const count = await one<{ n: number }>("SELECT count(*)::int AS n FROM sandbox_snapshots WHERE workspace_id = $1 AND status <> 'failed'", [sb.workspace_id]);
    if ((count?.n ?? 0) >= SANDBOX_LIMITS.maxSnapshotsPerWorkspace) throw new HttpError(429, 'snapshot_limit', `this workspace has ${count!.n} snapshots (limit ${SANDBOX_LIMITS.maxSnapshotsPerWorkspace}); delete one first`);
    const snapId = id('sbs');
    await q(
      'INSERT INTO sandbox_snapshots (id, workspace_id, sandbox_id, name, runtime, image, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [snapId, sb.workspace_id, sb.id, body.name ?? null, sb.runtime, sb.image, requireUser(req).id],
    );
    try {
      const store = await agentJson<{ key: string; digest: string; size: number }>(node, 'POST', `/sandboxes/${sb.id}/snapshot`, { json: { key: snapId }, timeoutMs: 15 * 60_000 });
      const row = await one("UPDATE sandbox_snapshots SET status = 'completed', store = $2, size_bytes = $3, finished_at = now() WHERE id = $1 RETURNING *", [snapId, store, store.size]);
      return reply.status(201).send(sandboxSnapshotOut(row!));
    } catch (err) {
      await q("UPDATE sandbox_snapshots SET status = 'failed', error = $2, finished_at = now() WHERE id = $1", [snapId, (err as Error).message.slice(0, 500)]);
      throw err;
    }
  });

  app.get('/workspaces/:ws/sandbox-snapshots', async (req) => {
    const { ws } = req.params as { ws: string };
    await workspaceRole(req, ws);
    const { sandboxId } = z.object({ sandboxId: z.string().max(64).optional() }).parse(req.query);
    const rows = await q('SELECT * FROM sandbox_snapshots WHERE workspace_id = $1 AND ($2::text IS NULL OR sandbox_id = $2) ORDER BY created_at DESC LIMIT 200', [ws, sandboxId ?? null]);
    return { items: rows.map(sandboxSnapshotOut) };
  });

  const snapshotFor = async (req: FastifyRequest, min: Role) => {
    const snap = await one('SELECT * FROM sandbox_snapshots WHERE id = $1', [(req.params as { id: string }).id]);
    if (!snap) throw notFound('snapshot');
    await workspaceRole(req, snap.workspace_id, min).catch((err) => { throw err.status === 403 ? err : notFound('snapshot'); });
    return snap;
  };

  app.get('/sandbox-snapshots/:id', async (req) => sandboxSnapshotOut(await snapshotFor(req, 'viewer')));

  app.delete('/sandbox-snapshots/:id', async (req, reply) => {
    const snap = await snapshotFor(req, 'developer');
    if (snap.status === 'pending') throw conflict('the snapshot is still being taken');
    await deleteSnapshotArchive(snap.id);
    await q('DELETE FROM sandbox_snapshots WHERE id = $1', [snap.id]);
    return reply.status(204).send();
  });
}
