import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestDatabase } from "@togiva/database/test-utils";
import { buildApp } from "../src/app.js";
import { JwtIdentityVerifier } from "../src/auth/verifier.js";
import { ConnectionCodeHasher } from "../src/modules/connection-codes/crypto.js";
import { coreJobHandlers } from "../src/modules/jobs/handlers.js";
import { JobWorker } from "../src/modules/jobs/queue.js";
import { runJobsTick } from "../src/modules/jobs/schedule.js";



describe("jobs tick endpoint", () => {
  const key = randomBytes(32).toString("base64");
  let t: Awaited<ReturnType<typeof createTestDatabase>>;
  let app: ReturnType<typeof buildApp>;

  beforeAll(async () => {
    t = await createTestDatabase();
    const worker = new JobWorker(t.db, coreJobHandlers);
    app = buildApp({
      db: t.db,
      verifier: new JwtIdentityVerifier({ jwtSecret: randomBytes(32).toString("hex"), audience: "authenticated" }),
      hasher: new ConnectionCodeHasher(new Map([[1, randomBytes(32)]]), 1),
      jobsTick: { key, run: () => runJobsTick(t.db, worker) },
    });
    await app.ready();
  });
  afterAll(async () => { await app?.close(); await t?.drop(); });

  it("refuses a missing or wrong key", async () => {
    expect((await app.inject({ method: "POST", url: "/internal/jobs/tick" })).statusCode).toBe(401);
    expect((await app.inject({ method: "POST", url: "/internal/jobs/tick", headers: { "x-togiva-jobs-key": "x".repeat(44) } })).statusCode).toBe(401);
  });

  it("enqueues the periodic jobs once per period and runs them", async () => {
    const first = await app.inject({ method: "POST", url: "/internal/jobs/tick", headers: { "x-togiva-jobs-key": key } });
    expect(first.statusCode).toBe(200);
    expect(first.json().processed).toBeGreaterThanOrEqual(4);
    await app.inject({ method: "POST", url: "/internal/jobs/tick", headers: { "x-togiva-jobs-key": key } });
    const r = await t.admin.query<{ job_type: string; n: number; done: number }>(
      "select job_type, count(*)::int as n, count(*) filter (where status = 'succeeded')::int as done from togiva.background_jobs where job_type in ('loyalty.reconcile', 'loyalty.points.expire_inactive') group by job_type");
    for (const row of r.rows) expect(row).toMatchObject({ n: 1, done: 1 });
    expect(r.rows).toHaveLength(2);
  });

  it("is not registered without a key", async () => {
    const plain = buildApp({
      db: t.db,
      verifier: new JwtIdentityVerifier({ jwtSecret: randomBytes(32).toString("hex"), audience: "authenticated" }),
      hasher: new ConnectionCodeHasher(new Map([[1, randomBytes(32)]]), 1),
    });
    expect((await plain.inject({ method: "POST", url: "/internal/jobs/tick", headers: { "x-togiva-jobs-key": key } })).statusCode).toBe(404);
    await plain.close();
  });
});
