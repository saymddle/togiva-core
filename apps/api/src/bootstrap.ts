import { Database } from "@togiva/database";
import { buildApp } from "./app.js";
import { JwtIdentityVerifier } from "./auth/verifier.js";
import type { AppConfig } from "./config.js";
import { ConnectionCodeHasher } from "./modules/connection-codes/crypto.js";
import { coreJobHandlers } from "./modules/jobs/handlers.js";
import { JobWorker } from "./modules/jobs/queue.js";
import { runJobsTick } from "./modules/jobs/schedule.js";

/** Wires the API from configuration. Shared by the long-running server and the serverless entry. */
export function createApi(config: AppConfig, opts: { applicationName?: string } = {}) {
  const db = new Database({ connectionString: config.databaseUrl, max: config.databasePoolMax, applicationName: opts.applicationName ?? "togiva-api" });
  const worker = config.jobsTickKey ? new JobWorker(db, coreJobHandlers) : null;
  const app = buildApp({
    db,
    verifier: new JwtIdentityVerifier(config.auth),
    hasher: new ConnectionCodeHasher(config.connectionCodes.keys, config.connectionCodes.activeKeyVersion),
    version: process.env.APP_VERSION,
    logger: { level: config.logLevel, redact: ["req.headers.authorization", "req.headers[\"x-togiva-jobs-key\"]"] },
    trustProxy: config.trustProxy,
    corsAllowedOrigins: config.corsAllowedOrigins,
    ...(worker && config.jobsTickKey ? { jobsTick: { key: config.jobsTickKey, run: () => runJobsTick(db, worker) } } : {}),
  });
  return { app, db };
}
