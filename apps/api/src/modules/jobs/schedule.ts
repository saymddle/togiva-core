import type { Database } from "@togiva/database";
import type { JobWorker } from "./queue.js";

/**
 * Enqueues the periodic maintenance jobs. Each job carries an idempotency key
 * for its period, so calling this more than once in a period (several
 * workers, or a retried tick) enqueues each job only once.
 */
export async function enqueuePeriodicJobs(db: Database, now = Date.now()): Promise<void> {
  const minute = Math.floor(now / 60_000);
  const hour = Math.floor(minute / 60);
  await db.asService({ userId: null }, async (tx) => {
    await tx.query("select togiva.enqueue_job('connection_codes.sweep', '{}'::jsonb, null, $1)", [`sweep:${minute}`]);
    await tx.query("select togiva.enqueue_job('loyalty.redemptions.sweep', '{}'::jsonb, null, $1)", [`sweep:${minute}`]);
    await tx.query("select togiva.enqueue_job('loyalty.reconcile', '{}'::jsonb, null, $1)", [`reconcile:${hour}`]);
    await tx.query("select togiva.enqueue_job('loyalty.points.expire_inactive', '{}'::jsonb, null, $1)", [`expire-inactive:${Math.floor(hour / 24)}`]);
  });
}

/**
 * One scheduler tick for hosts without a long-running worker (serverless):
 * enqueue the periodic jobs, then drain the queue until it is empty or the
 * time budget is spent. Returns the number of jobs processed.
 */
export async function runJobsTick(db: Database, worker: JobWorker, budgetMs = 20_000): Promise<number> {
  const deadline = Date.now() + budgetMs;
  await enqueuePeriodicJobs(db);
  let processed = 0;
  while (Date.now() < deadline) {
    const n = await worker.runOnce();
    if (n === 0) break;
    processed += n;
  }
  return processed;
}
