import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { attachSession } from '../plugins/auth.js';
import { requireCsrfToken } from '../plugins/csrf.js';
import type { RateLimiter } from '../plugins/rate-limit.js';
import type { AuthRuntime } from '../services/auth-runtime.js';
import type { FilesService } from '../services/files.service.js';
import type { NotifyService } from '../services/notify.service.js';
import type { ProjectStoreService } from '../services/project-store.service.js';
import type { ProjectsRepository } from '../services/projects.service.js';
import type { ResourceSampler } from '../services/resources.service.js';
import type { UploadsService } from '../services/uploads.service.js';
import { ExportsRepository } from '../services/exports.service.js';
import type { Watchdog } from '../services/watchdog.service.js';
import type { RequestBodyTimeouts } from '../utils/request-body-timeouts.js';
import auditRoutes from './audit.js';
import authRoutes from './auth.js';
import fileRoutes from './files.js';
import metricsRoutes from './metrics.js';
import notificationRoutes from './notifications.js';
import exportRoutes from './exports.js';
import projectRoutes from './projects.js';
import securityRoutes from './security.js';
import settingsRoutes from './settings.js';
import sessionRoutes from './sessions.js';
import uploadRoutes from './uploads.js';

/**
 * Everything under `/${basePath}/api`.
 *
 * Registered as one encapsulated plugin so the two hooks below apply to the API
 * and nothing else: the shell HTML and `bootstrap.js` have no session to resolve
 * and no body to reject, and running the hooks for them would only add a database
 * read to every asset fetch.
 *
 * It is also the **correct ancestor for the shared rejected-connection guard**
 * (M2.3 P6b2g). A body refused on one route marks its connection so no later
 * request on that same connection is executed; because every API mutation — in
 * every plugin, not just uploads — is a descendant of this scope, one guard
 * hook here covers them all, while a guard installed inside the uploads plugin
 * alone would leave a pipelined `/api/projects` mutation unguarded.
 */
export default async function apiRoutes(
  app: FastifyInstance,
  opts: {
    runtime: AuthRuntime;
    limiter: RateLimiter;
    metrics: ResourceSampler;
    notify: NotifyService;
    watchdog: Watchdog;
    projectStore: ProjectStoreService;
    projects: ProjectsRepository;
    files: FilesService;
    uploads: UploadsService;
    /** `env.PANEL_UPLOAD_MAX_BYTES`: the one number both the route and the service cap at. */
    uploadMaxBytes: number;
    /**
     * The shared rejected-connection set, owned by `app.ts`'s
     * `RequestBodyTimeouts` instance — which also marks into it when it
     * delivers an ordinary 408 itself. One set, so both refusal paths join the
     * same ancestor hijack below.
     */
    refusedConnections: WeakSet<object>;
    /** The per-request receive-timeout policy; the chunk route upgrades through it. */
    bodyPolicy: RequestBodyTimeouts;
    /** The one read-only export list (M2.4); it owns the `exports` table's queries. */
    exports: ExportsRepository;
  },
): Promise<void> {
  const { runtime, limiter } = opts;

  // ── The shared rejected-connection guard ──────────────────────────────────
  //
  // A body that is refused before it is consumed (an oversized chunk, an early
  // 413) leaves unread bytes on the socket. `Connection: close` alone cannot
  // stop a *pipelined* follow-up request that already arrived in the same
  // segment from being emitted — it only stops its response from being written.
  // So the connection is marked here, in the same synchronous step that refuses
  // the body, and this hook — registered first, before the session, limiter or
  // CSRF hooks — hijacks any request that arrives on a marked connection:
  // `reply.hijack()` ends the hook chain before any handler (and before any
  // rate-limit token is spent) runs, so unread bytes can never become a
  // mutation. One set, one hook, at the ancestor every API route inherits.
  const refusedConnections = opts.refusedConnections;

  app.addHook('onRequest', async (req: FastifyRequest, reply: FastifyReply) => {
    if (refusedConnections.has(req.raw.socket)) reply.hijack();
  });

  // Order matters, and each step earns its place before the next one's cost:
  //
  //  1. `attachSession` — one indexed-free scan of the sessions table, and only
  //     when a cookie is actually present. Everything below needs to know whether
  //     there is a session, including which bucket to charge.
  //  2. the rate limiter — before the CSRF HMAC, so a flood of token-less requests
  //     is throttled rather than merely rejected one at a time.
  //  3. the CSRF check — last, because it is the one that needs both the session and
  //     the cookie the client presented.
  //
  // The `Origin` and `Host` check is *not* here: it lives at the root scope in
  // `app.ts` so it also covers the shell, `bootstrap.js` and `/healthz`.
  app.addHook('onRequest', attachSession(runtime));
  app.addHook('onRequest', limiter.sessionAware());
  app.addHook('onRequest', requireCsrfToken(runtime));

  // Keep the client's copy of the cookie on the same schedule as the row.
  //
  // `resolve()` slid the server-side idle deadline during `attachSession`; without
  // this the browser would still be holding the Max-Age issued at login and would
  // discard the cookie eight hours after that, mid-session. `refreshSession`
  // declines to act when the response already carries a session `Set-Cookie`, so a
  // rotation or a logout is never overwritten with the value it just replaced.
  //
  // `req.session ?? null` rather than `req.session !== null`: `onSend` runs on the
  // way out of a request that a *root* hook rejected before `attachSession` ever
  // ran, and there the decorator's value is `undefined`, not null. Reading a cookie
  // at that point threw inside `onSend`, which is too late for the error handler to
  // help — Fastify fell back to its default serialiser and put the internal message
  // in the body of what should have been a bare 403.
  app.addHook('onSend', async (req, reply, payload) => {
    const session = req.session ?? null;
    if (session !== null) runtime.cookies.refreshSession(req, reply, session);
    return payload;
  });

  await app.register(authRoutes, { runtime });
  await app.register(sessionRoutes, { runtime });
  await app.register(securityRoutes, { runtime });
  await app.register(settingsRoutes, { runtime });
  await app.register(auditRoutes, { runtime });
  await app.register(metricsRoutes, { metrics: opts.metrics, watchdog: opts.watchdog });
  await app.register(notificationRoutes, { runtime, notify: opts.notify });
  await app.register(exportRoutes, { exports: opts.exports });
  await app.register(projectRoutes, {
    runtime,
    projects: opts.projects,
    projectStore: opts.projectStore,
  });
  // Last, and a separate encapsulated plugin: the two content-type parsers it adds
  // belong to its own routes only (see the comment there), and registration order is
  // what keeps `text/plain` meaning one thing inside it and another outside.
  await app.register(fileRoutes, {
    files: opts.files,
    uploadMaxBytes: opts.uploadMaxBytes,
  });
  await app.register(uploadRoutes, {
    uploads: opts.uploads,
    uploadMaxBytes: opts.uploadMaxBytes,
    refusedConnections: opts.refusedConnections,
    bodyPolicy: opts.bodyPolicy,
  });
}
