import { isPgError, PgErrorCode, type Queryable } from "@togiva/database";
import type { AdjustmentRequestSummary, MissingPointsRequest, StoreActivityItem, StoreMember, StoreMemberDetail } from "@togiva/shared-types";
import { AppError } from "../../errors.js";
import { SELECT, summary, type AdjustmentRow } from "./adjustments.js";
import { evaluateEarning } from "./engine.js";
import { activeProgram, balanceOf, findAccount, lockAccount, requireActiveProgram, rulesOf, versionAt } from "./program.js";

/*
 * The store's side of the rewards program: find a member by membership
 * number, see what happened at this store (linked orders, rewards and deals
 * applied, points requests) and ask corporate for points a member missed.
 * Staff never see contact details here, only first name and last initial.
 */

/** How far back a receipt can be claimed. */
export const MISSING_POINTS_WINDOW_DAYS = 30;

const displayName = (first: string | null, last: string | null) => {
  const f = first?.trim();
  const l = last?.trim();
  return f ? (l ? `${f} ${l[0]!.toUpperCase()}.` : f) : "Member";
};

interface MemberRow { id: string; membership_number: string; status: StoreMember["status"]; joined_at: Date; first_name: string | null; last_name: string | null }

async function memberByNumber(tx: Queryable, organizationId: string, membershipNumber: string): Promise<MemberRow> {
  const r = await tx.query<MemberRow>(
    `select oc.id, oc.membership_number, oc.status, oc.joined_at, p.first_name, p.last_name
       from togiva.organization_customers oc join togiva.customer_profiles p on p.id = oc.customer_profile_id
      where oc.organization_id = $1 and oc.membership_number = $2`,
    [organizationId, membershipNumber.replace(/\s+/g, "")],
  );
  if (!r.rows[0]) throw new AppError("not_found", "No member has that number");
  return r.rows[0];
}

export async function getStoreMember(tx: Queryable, organizationId: string, locationId: string, membershipNumber: string): Promise<StoreMemberDetail> {
  const m = await memberByNumber(tx, organizationId, membershipNumber);
  const program = await activeProgram(tx, organizationId);
  const account = program ? await findAccount(tx, m.id, program.id) : null;
  const balance = account ? await balanceOf(tx, account.id) : { available: 0, pending: 0 };
  const last = account
    ? (await tx.query<{ at: Date | null }>("select max(occurred_at) as at from togiva.loyalty_ledger where loyalty_account_id = $1 and entry_type = 'earn'", [account.id])).rows[0]?.at ?? null
    : null;
  await tx.query("select togiva.write_audit($1, 'customer.membership_viewed', 'organization_customer', $2, '{}'::jsonb, $3)", [organizationId, m.id, locationId]);
  const { items } = await listStoreActivity(tx, organizationId, locationId, { limit: 20, organizationCustomerId: m.id });
  return {
    member: {
      organizationCustomerId: m.id, membershipNumber: m.membership_number, displayName: displayName(m.first_name, m.last_name), status: m.status,
      memberSince: m.joined_at.toISOString(), availablePoints: balance.available, pendingPoints: balance.pending, lastVisitAt: last?.toISOString() ?? null,
    },
    activity: items,
  };
}

/** What happened at one store, newest first. Optionally for one member. */
export async function listStoreActivity(
  tx: Queryable, organizationId: string, locationId: string, page: { cursor?: string; limit: number; organizationCustomerId?: string },
): Promise<{ items: StoreActivityItem[]; nextCursor: string | null }> {
  const cur = page.cursor ? Buffer.from(page.cursor, "base64url").toString().split("|") : null;
  const r = await tx.query<{
    id: string; kind: StoreActivityItem["kind"]; occurred_at: Date; points: string | null; amount_minor: string | null; order_reference: string | null;
    name: string | null; status: string | null; membership_number: string; first_name: string | null; last_name: string | null;
  }>(
    `with items as (
       select 'purchase:' || a.id as id, 'purchase' as kind, a.created_at as occurred_at, a.organization_customer_id as oc_id,
              case when a.status = 'confirmed' then coalesce(e.points, 0) end as points,
              coalesce(e.amount, t.subtotal_minor) as amount_minor, coalesce(a.external_order_id, t.external_order_id) as order_reference, null::text as name,
              case a.status when 'pending_pos_confirmation' then 'waiting' when 'confirmed' then 'earned' when 'needs_review' then 'needs_review' else 'not_counted' end as status
         from togiva.customer_transaction_associations a
         left join togiva.pos_transactions t on t.id = a.pos_transaction_id
         left join lateral (
           select sum(l.points) filter (where l.entry_type in ('earn', 'bonus')) as points, max((l.metadata->>'eligibleMinor')::bigint) as amount
             from togiva.loyalty_ledger l where l.source_type = 'pos_transaction' and l.source_id = a.pos_transaction_id::text) e on a.pos_transaction_id is not null
        where a.organization_id = $1 and a.location_id = $2
       union all
       select 'reward:' || r.id, 'reward_applied', r.completed_at, acc.organization_customer_id, -r.points_cost, null, null, rw.name, null
         from togiva.reward_redemptions r
         join togiva.loyalty_accounts acc on acc.id = r.loyalty_account_id
         join togiva.rewards rw on rw.id = r.reward_id
        where r.organization_id = $1 and r.location_id = $2 and r.status = 'completed'
       union all
       select 'deal:' || d.id, 'deal_applied', d.completed_at, d.organization_customer_id, null, null, null, dl.name, null
         from togiva.deal_redemptions d join togiva.deals dl on dl.id = d.deal_id
        where d.organization_id = $1 and d.location_id = $2 and d.status = 'completed'
       union all
       select 'request:' || q.id, 'points_request', q.created_at, acc.organization_customer_id, q.points,
              coalesce(q.purchase_amount_minor, nullif(q.qualifying_amount_minor, 0)), q.order_reference, q.kind,
              case q.status when 'approved' then 'applied' else q.status end
         from togiva.loyalty_adjustment_requests q join togiva.loyalty_accounts acc on acc.id = q.loyalty_account_id
        where q.organization_id = $1 and q.location_id = $2
     )
     select i.id, i.kind, i.occurred_at, i.points, i.amount_minor, i.order_reference, i.name, i.status, oc.membership_number, p.first_name, p.last_name
       from items i
       join togiva.organization_customers oc on oc.id = i.oc_id
       join togiva.customer_profiles p on p.id = oc.customer_profile_id
      where ($3::uuid is null or i.oc_id = $3)
        and ($4::timestamptz is null or (i.occurred_at, i.id) < ($4, $5))
      order by i.occurred_at desc, i.id desc limit $6`,
    [organizationId, locationId, page.organizationCustomerId ?? null, cur?.[0] ?? null, cur?.[1] ?? null, page.limit + 1],
  );
  const rows = r.rows.slice(0, page.limit);
  const describe = (row: (typeof rows)[number]): string => {
    switch (row.kind) {
      case "purchase":
        return row.status === "waiting" ? "Order linked, waiting for the register" : row.status === "earned" ? "Purchase"
          : row.status === "needs_review" ? "Order linked, needs review" : "Order link cancelled";
      case "reward_applied": return `Reward: ${row.name}`;
      case "deal_applied": return `Deal: ${row.name}`;
      case "points_request": return row.name === "missing_purchase" ? "Missing points request" : "Points correction request";
    }
  };
  const items: StoreActivityItem[] = rows.map((row) => ({
    id: row.id, kind: row.kind, occurredAt: row.occurred_at.toISOString(), membershipNumber: row.membership_number,
    memberName: displayName(row.first_name, row.last_name), points: row.points === null ? null : Number(row.points),
    amountMinor: row.amount_minor === null ? null : Number(row.amount_minor), orderReference: row.order_reference, description: describe(row), status: row.status,
  }));
  const last = rows[rows.length - 1];
  return { items, nextCursor: r.rows.length > page.limit && last ? Buffer.from(`${last.occurred_at.toISOString()}|${last.id}`).toString("base64url") : null };
}

/** Today's date (YYYY-MM-DD) at the store. */
const localDate = (at: Date, timezone: string) => new Intl.DateTimeFormat("en-CA", { timeZone: timezone }).format(at);
/** 23:59:59 on a date in an IANA zone, as epoch ms. */
function endOfDay(date: string, timezone: string): number {
  const utc = Date.parse(`${date}T23:59:59Z`);
  const wall = (zone: string) => Date.parse(new Date(utc).toLocaleString("sv-SE", { timeZone: zone }).replace(" ", "T") + "Z");
  return utc + (wall("UTC") - wall(timezone));
}
const addDays = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

/**
 * A store's claim for a purchase the member forgot to link. Points are worked
 * out here from the receipt amount, with the base earning rate of the program
 * version in effect that day (bonus rules are not applied). The result is an
 * ordinary adjustment request that corporate approves or rejects.
 */
export async function requestMissingPoints(
  tx: Queryable, ctx: { userId: string }, organizationId: string, locationId: string, input: MissingPointsRequest, now = new Date(),
): Promise<AdjustmentRequestSummary> {
  const program = await requireActiveProgram(tx, organizationId);
  const loc = (await tx.query<{ timezone: string }>("select timezone from togiva.locations where id = $1 and organization_id = $2", [locationId, organizationId])).rows[0];
  if (!loc) throw new AppError("not_found", "Store not found");
  const m = await memberByNumber(tx, organizationId, input.membershipNumber);
  if (m.status !== "active") throw new AppError("validation_failed", "This membership is not active", { details: [{ path: ["membershipNumber"], message: "This membership is not active" }] });

  const today = localDate(now, loc.timezone);
  if (input.purchasedOn > today) {
    throw new AppError("validation_failed", "The purchase date is in the future", { details: [{ path: ["purchasedOn"], message: "The purchase date can't be in the future" }] });
  }
  if (input.purchasedOn < addDays(today, -MISSING_POINTS_WINDOW_DAYS)) {
    throw new AppError("validation_failed", `Receipts older than ${MISSING_POINTS_WINDOW_DAYS} days can't be claimed`,
      { details: [{ path: ["purchasedOn"], message: `Receipts older than ${MISSING_POINTS_WINDOW_DAYS} days can't be claimed` }] });
  }
  if (Date.parse(`${input.purchasedOn}T00:00:00Z`) + 86_400_000 < m.joined_at.getTime()) {
    throw new AppError("validation_failed", "The purchase was before the member joined", { details: [{ path: ["purchasedOn"], message: "This purchase was before they joined" }] });
  }

  const linked = await tx.query(
    `select 1 from togiva.customer_transaction_associations
      where organization_id = $1 and location_id = $2 and lower(external_order_id) = lower($3)
        and status in ('pending_pos_confirmation', 'confirmed', 'needs_review') limit 1`,
    [organizationId, locationId, input.orderReference],
  );
  if (linked.rowCount) throw new AppError("order_already_associated", "This order is already linked to a member, so its points come from the register");

  // The receipt has no time, so use the end of that day at the store (or now, for today):
  // the version in effect when the day closed, which never shortchanges a member after a rate increase.
  const purchasedAt = new Date(Math.min(now.getTime(), endOfDay(input.purchasedOn, loc.timezone)));
  const version = await versionAt(tx, program.id, purchasedAt);
  if (!version) throw new AppError("loyalty_program_unavailable", "The rewards program was not running on that date");
  const rules = (await rulesOf(tx, version.id)).filter((r) => r.ruleType === "base_rate");
  const result = evaluateEarning({
    config: version.config, rules,
    txn: {
      currency: program.currency, subtotalMinor: input.purchaseAmountMinor, discountMinor: 0, taxMinor: 0, tipMinor: 0, serviceChargeMinor: 0, feeMinor: 0,
      totalMinor: input.purchaseAmountMinor, refundedMinor: 0, voided: false, purchasedAt, locationId, regionIds: [], timezone: loc.timezone, items: [],
    },
    member: { tierRank: null, tierMultiplier: 1, priorVisitsInPeriod: 0 },
  });
  if (result.basePoints <= 0) {
    throw new AppError("validation_failed", "This purchase doesn't earn any points", { details: [{ path: ["purchaseAmountMinor"], message: "This amount doesn't earn any points" }] });
  }

  const account = await lockAccount(tx, organizationId, m.id, program.id);
  const reason = [`Missing points for order ${input.orderReference} on ${input.purchasedOn}`, input.note].filter(Boolean).join(". ");
  let id: string;
  try {
    await tx.query("savepoint missing_points");
    const r = await tx.query<{ id: string }>(
      `insert into togiva.loyalty_adjustment_requests (organization_id, loyalty_account_id, location_id, points, qualifying_amount_minor, reason, requested_by,
         kind, order_reference, purchased_on, purchase_amount_minor)
       values ($1, $2, $3, $4, $5, $6, $7, 'missing_purchase', $8, $9, $10) returning id`,
      [organizationId, account.id, locationId, result.basePoints, result.eligibleMinor, reason, ctx.userId, input.orderReference, input.purchasedOn, input.purchaseAmountMinor],
    );
    id = r.rows[0]!.id;
  } catch (err) {
    if (isPgError(err, PgErrorCode.uniqueViolation)) throw new AppError("conflict", "Points for this order have already been requested");
    throw err;
  }
  await tx.query("select togiva.write_audit($1, 'loyalty.missing_points_requested', 'loyalty_adjustment_request', $2, $3, $4)",
    [organizationId, id, JSON.stringify({ points: result.basePoints, orderReference: input.orderReference, purchasedOn: input.purchasedOn }), locationId]);
  return summary((await tx.query<AdjustmentRow>(`${SELECT} where r.id = $1`, [id])).rows[0]!);
}
