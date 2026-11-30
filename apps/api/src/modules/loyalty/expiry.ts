import type { Queryable } from "@togiva/database";
import type { JobHandler } from "../jobs/queue.js";
import { appendLedger } from "./earning.js";
import { balanceOf, versionAt, type Account } from "./program.js";

/*
 * Job 'loyalty.points.expire_inactive' (daily). When the program version in
 * effect sets inactivityExpiryMonths, a member whose last purchase (or, with
 * none, whose account opening) is older than that loses the available
 * balance: one 'expiration' entry for the whole amount. Pending points are
 * untouched; they become available later and the clock restarts with the
 * purchase that earned them. Idempotent per account and last activity.
 */
export const expireInactivePoints: JobHandler = async (tx) => {
  const programs = await tx.query<{ id: string }>("select id from togiva.loyalty_programs where status = 'active'");
  const now = new Date();
  for (const p of programs.rows) {
    const version = await versionAt(tx, p.id, now);
    const months = version?.config.inactivityExpiryMonths;
    if (!months) continue;
    await expireProgram(tx, p.id, months, now);
  }
};

async function expireProgram(tx: Queryable, programId: string, months: number, now: Date) {
  const r = await tx.query<{ id: string; last_activity: Date }>(
    `select a.id, coalesce(max(l.occurred_at) filter (where l.entry_type = 'earn'), a.opened_at) as last_activity
       from togiva.loyalty_accounts a
       left join togiva.loyalty_ledger l on l.loyalty_account_id = a.id
      where a.loyalty_program_id = $1 and a.status = 'active'
      group by a.id
     having coalesce(max(l.occurred_at) filter (where l.entry_type = 'earn'), a.opened_at) < $2::timestamptz - make_interval(months => $3)
        and coalesce(sum(l.points) filter (where coalesce(l.available_at, l.occurred_at) <= $2), 0) > 0
      limit 1000`,
    [programId, now, months],
  );
  for (const row of r.rows) {
    const locked = await tx.query("select * from togiva.loyalty_accounts where id = $1 for update skip locked", [row.id]);
    const a = locked.rows[0];
    if (!a) continue;
    const available = (await balanceOf(tx, row.id)).available;
    if (available <= 0) continue;
    const account: Account = { id: a.id, organizationId: a.organization_id, organizationCustomerId: a.organization_customer_id, programId: a.loyalty_program_id, currentTierId: a.current_tier_id, status: a.status, openedAt: a.opened_at };
    await appendLedger(tx, {
      account, entryType: "expiration", points: -available, sourceType: "expiration_job", sourceId: row.id,
      idempotencyKey: `inactivity-expiry:${row.id}:${row.last_activity.toISOString()}`, occurredAt: now,
      metadata: { reason: "inactivity", months, lastActivityAt: row.last_activity.toISOString() },
    });
    await tx.query("select togiva.refresh_loyalty_projection($1)", [row.id]);
  }
}
