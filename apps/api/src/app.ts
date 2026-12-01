import { timingSafeEqual } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { v1 } from "@togiva/api-contracts";
import type { Database } from "@togiva/database";
import type { IdentityVerifier } from "./auth/verifier.js";
import { AppError } from "./errors.js";
import { registerRoute } from "./http/register.js";
import "./http/request-context.js";
import { ConnectionCodeHasher } from "./modules/connection-codes/crypto.js";
import { connectionCodeRoutes } from "./modules/connection-codes/routes.js";
import { ConnectionCodeService } from "./modules/connection-codes/service.js";
import { contentRoutes } from "./modules/content/routes.js";
import { posRoutes } from "./modules/pos/routes.js";
import { staffRoutes } from "./modules/staff/routes.js";
import { enroll } from "./modules/identity/enrollment.js";
import { ensureUserProfile, getMe } from "./modules/identity/service.js";
import { loyaltyRoutes } from "./modules/loyalty/routes.js";
import { getLocation, getOrganizationBySlug, listLocations } from "./modules/organizations/service.js";

export interface AppDeps {
  db: Database;
  verifier: IdentityVerifier;
  hasher: ConnectionCodeHasher;
  version?: string;
  logger?: boolean | object;
  trustProxy?: boolean;
  /** Browser origins allowed to call the API (exact match, e.g. https://app.example.com). */
  corsAllowedOrigins?: string[];
  /**
   * Scheduler tick for serverless hosts: POST /internal/jobs/tick with the
   * shared key in x-togiva-jobs-key runs `run` (enqueue periodic jobs and
   * drain the queue). Not registered when absent.
   */
  jobsTick?: { key: string; run: () => Promise<number> };
}

export function buildApp(deps: AppDeps): FastifyInstance {
  const app = Fastify({
    logger: deps.logger ?? false,
    trustProxy: deps.trustProxy ?? false,
    genReqId: () => crypto.randomUUID(),
    // Never log tokens or connection codes.
    // (Fastify's default serializers do not log bodies or headers.)
  });
  const { db } = deps;

  // CORS for the client web applications. Exact-origin allow list; no
  // credentials mode (auth is a bearer token, never a cookie).
  const allowedOrigins = new Set(deps.corsAllowedOrigins ?? []);
  app.addHook("onRequest", async (req, reply) => {
    const origin = req.headers.origin;
    if (!origin || !allowedOrigins.has(origin)) return;
    reply.header("access-control-allow-origin", origin);
    reply.header("vary", "Origin");
    reply.header("access-control-expose-headers", "retry-after");
    if (req.method === "OPTIONS") {
      reply.header("access-control-allow-methods", "GET,POST,PUT,PATCH,DELETE");
      reply.header("access-control-allow-headers", "authorization,content-type");
      reply.header("access-control-max-age", "600");
      return reply.status(204).send();
    }
  });
  app.options("*", async (_req, reply) => reply.status(204).send());

  app.decorateRequest("identity", null);
  app.addHook("onRequest", async (req) => {
    const header = req.headers.authorization;
    if (!header) return;
    const [scheme, token] = header.split(" ");
    if (scheme?.toLowerCase() !== "bearer" || !token) throw new AppError("unauthenticated", "Malformed Authorization header");
    try {
      req.identity = await deps.verifier.verify(token);
    } catch {
      throw new AppError("unauthenticated", "Invalid or expired token");
    }
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) {
      if (err.extra.retryAfterSeconds) reply.header("retry-after", String(err.extra.retryAfterSeconds));
      return reply.status(err.status).send({ error: { code: err.code, message: err.message, requestId: req.id, details: err.extra.details, retryAfterSeconds: err.extra.retryAfterSeconds } });
    }
    const fastifyErr = err as { statusCode?: number; validation?: unknown };
    if (fastifyErr.statusCode && fastifyErr.statusCode < 500) {
      return reply.status(fastifyErr.statusCode).send({ error: { code: "validation_failed", message: "Malformed request", requestId: req.id } });
    }
    req.log.error({ err }, "unhandled error");
    return reply.status(500).send({ error: { code: "internal_error", message: "Something went wrong", requestId: req.id } });
  });

  registerRoute(app, db, v1.health, async ({ req }) => {
    const ok = await db.pool.query("select 1").then(() => true, (err: { code?: string; message?: string }) => {
      req.log.error({ code: err.code, reason: err.message }, "database health check failed");
      return false;
    });
    return { status: "ok" as const, version: deps.version ?? "dev", database: ok ? ("ok" as const) : ("unavailable" as const) };
  });

  registerRoute(app, db, v1.getMe, async ({ req, ctx }) => {
    await ensureUserProfile(db, req.identity!, ctx.requestId);
    return getMe(db, { userId: ctx.userId!, requestId: ctx.requestId });
  });

  registerRoute(app, db, v1.enroll, async ({ req, ctx, params, body, setStatus }) => {
    await ensureUserProfile(db, req.identity!, ctx.requestId);
    const { created, membership } = await enroll(db, { userId: ctx.userId!, requestId: ctx.requestId }, params.organizationId, body);
    if (!created) setStatus(200);
    return membership;
  });

  registerRoute(app, db, v1.getOrganizationBySlug, ({ ctx, params }) => getOrganizationBySlug(db, ctx, params.slug));
  registerRoute(app, db, v1.listLocations, ({ ctx, params, query }) => listLocations(db, ctx, params.organizationId, query));
  registerRoute(app, db, v1.getLocation, ({ ctx, params }) => getLocation(db, ctx, params.organizationId, params.locationId));

  connectionCodeRoutes(app, db, new ConnectionCodeService(db, deps.hasher));
  loyaltyRoutes(app, db);
  contentRoutes(app, db);
  posRoutes(app, db);
  staffRoutes(app, db);

  if (deps.jobsTick) {
    const { key, run } = deps.jobsTick;
    const expected = Buffer.from(key);
    app.post("/internal/jobs/tick", async (req, reply) => {
      const given = Buffer.from(String(req.headers["x-togiva-jobs-key"] ?? ""));
      if (given.length !== expected.length || !timingSafeEqual(given, expected)) {
        return reply.status(401).send({ error: { code: "unauthenticated", message: "Missing or wrong jobs key", requestId: req.id } });
      }
      const processed = await run();
      return { processed };
    });
  }
  return app;
}
