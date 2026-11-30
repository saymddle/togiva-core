import { randomUUID } from "node:crypto";
import type { Queryable } from "@togiva/database";
import type { CheckoutOrder, CustomerRedemption, MemberOrder, OrderItem } from "@togiva/shared-types";
import { AppError } from "../../errors.js";
import type { JobHandler } from "../jobs/queue.js";
import { REWARD_SELECT, rewardEligibility, type RewardRow } from "./customer.js";
import { DEAL_SELECT, dealEligibility, type DealRow } from "./deals.js";
import { appendLedger } from "./earning.js";
import { balanceOf, findAccount, lockAccount, memberOf, requireActiveProgram, tierRankOf, type Account } from "./program.js";

/*
 * The member's order: at most one reward and one deal, held until a cashier
 * applies them after identifying the member with the four-digit code.
 *
 * Rewards are rows of reward_redemptions ('issued' = held, 'completed' =
 * applied). Holding a reward debits its points at once; a hold that expires
 * or is removed appends a compensating 'redeem_reversal'. Deals are rows of
 * deal_redemptions and cost no points.
 *
 * There is no separate redemption credential: the code only identifies the
 * member, and only the cashier holding that code's reservation, at the store
 * the item was held for, can apply it.
 */

/** After the order is linked (code consumed), the cashier can still apply items for this long. */
const APPLY_GRACE_AFTER_LINK = "30 minutes";

interface RedemptionRow {
  id: string; organization_id: string; reward_id: string; loyalty_account_id: string; location_id: string;
  status: "issued" | "completed" | "expired" | "cancelled" | "reversed";
  points_cost: string; issued_at: Date; expires_at: Date; completed_at: Date | null; idempotency_key: string;
  reward_name: string; pos_discount_ref: string | null;
}
interface DealRedemptionRow {
  id: string; organization_id: string; deal_id: string; organization_customer_id: string; member_deal_id: string | null; location_id: string;
  status: "held" | "completed" | "released" | "expired"; held_at: Date; expires_at: Date; completed_at: Date | null; idempotency_key: string;
  deal_name: string; deal_type: DealRow["deal_type"]; amount_minor: string | null; percent_off: string | null; currency: string | null;
  min_purchase_minor: string; pos_discount_ref: string | null;
}

const REDEMPTION_SELECT = `select rr.*, rw.name as reward_name, rw.pos_discount_ref
  from togiva.reward_redemptions rr join togiva.rewards rw on rw.id = rr.reward_id`;
const DEAL_REDEMPTION_SELECT = `select dr.*, d.name as deal_name, d.deal_type, d.amount_minor, d.percent_off, d.currency, d.min_purchase_minor, d.pos_discount_ref
  from togiva.deal_redemptions dr join togiva.deals d on d.id = dr.deal_id`;

const rewardStatus = { issued: "held", completed: "applied", cancelled: "released", reversed: "released", expired: "expired" } as const;

function rewardItem(r: RedemptionRow, now = new Date()): OrderItem {
  const status = r.status === "issued" && r.expires_at <= now ? "expired" : rewardStatus[r.status];
  return {
    id: r.id, kind: "reward", refId: r.reward_id, name: r.reward_name, locationId: r.location_id, status, pointsCost: Number(r.points_cost),
    holdExpiresAt: r.expires_at.toISOString(), appliedAt: r.completed_at?.toISOString() ?? null, deal: null, posDiscountRef: r.pos_discount_ref,
  };
}

function dealItem(r: DealRedemptionRow, now = new Date()): OrderItem {
  const status = r.status === "held" ? (r.expires_at <= now ? "expired" : "held") : r.status === "completed" ? "applied" : r.status;
  return {
    id: r.id, kind: "deal", refId: r.deal_id, name: r.deal_name, locationId: r.location_id, status, pointsCost: 0,
    holdExpiresAt: r.expires_at.toISOString(), appliedAt: r.completed_at?.toISOString() ?? null,
    deal: {
      dealType: r.deal_type, amountMinor: r.amount_minor === null ? null : Number(r.amount_minor), percentOff: r.percent_off === null ? null : Number(r.percent_off),
      currency: r.currency, minPurchaseMinor: Number(r.min_purchase_minor),
    },
    posDiscountRef: r.pos_discount_ref,
  };
}

async function adjustInventory(tx: Queryable, rewardId: string, locationId: string, change: "reserve" | "release" | "redeem"): Promise<boolean> {
  const set = change === "reserve" ? "quantity_reserved = quantity_reserved + 1"
    : change === "release" ? "quantity_reserved = greatest(quantity_reserved - 1, 0)"
    : "quantity_reserved = greatest(quantity_reserved - 1, 0), quantity_redeemed = quantity_redeemed + 1";
  const guard = change === "reserve" ? "and quantity_reserved + quantity_redeemed < quantity_total" : "";
  const scopes = await tx.query<{ id: string }>("select id from togiva.reward_inventory where reward_id = $1 and (location_id is null or location_id = $2)", [rewardId, locationId]);
  for (const s of scopes.rows) {
    const r = await tx.query(`update togiva.reward_inventory set ${set} where id = $1 ${guard}`, [s.id]);
    if (!r.rowCount) return false;
  }
  return true;
}

/** Ends a reward hold and gives the points back (removed by the member, or expired unused). */
async function releaseReward(tx: Queryable, red: { id: string; organization_id: string; loyalty_account_id: string; reward_id: string; location_id: string; points_cost: string }, newStatus: "cancelled" | "expired") {
  const acct = await tx.query("select * from togiva.loyalty_accounts where id = $1 for update", [red.loyalty_account_id]);
  const a = acct.rows[0];
  const account: Account = { id: a.id, organizationId: a.organization_id, organizationCustomerId: a.organization_customer_id, programId: a.loyalty_program_id, currentTierId: a.current_tier_id, status: a.status, openedAt: a.opened_at };
  let entryId: string | null = null;
  if (Number(red.points_cost) > 0) {
    const debit = await tx.query<{ id: string }>("select id from togiva.loyalty_ledger where organization_id = $1 and idempotency_key = $2", [red.organization_id, `redeem:${red.id}`]);
    entryId = await appendLedger(tx, {
      account, entryType: "redeem_reversal", points: Number(red.points_cost), sourceType: "reward_redemption", sourceId: red.id, locationId: red.location_id,
      reversesEntryId: debit.rows[0]?.id ?? null, idempotencyKey: `redeem-reversal:${red.id}`, occurredAt: new Date(), metadata: { reason: newStatus },
    });
  }
  await tx.query("update togiva.reward_redemptions set status = $2, reversal_ledger_entry_id = coalesce($3, reversal_ledger_entry_id) where id = $1", [red.id, newStatus, entryId]);
  await adjustInventory(tx, red.reward_id, red.location_id, "release");
  await tx.query("select togiva.refresh_loyalty_projection($1)", [account.id]);
}

async function requireParticipatingLocation(tx: Queryable, organizationId: string, locationId: string) {
  const loc = await tx.query("select 1 from togiva.locations where id = $1 and organization_id = $2 and status = 'active' and loyalty_participating", [locationId, organizationId]);
  if (!loc.rowCount) throw new AppError("location_not_participating", "That location is not participating");
}

const slotTaken = (kind: "reward" | "deal") =>
  new AppError("order_slot_taken", kind === "reward" ? "You already have a reward on this order. Remove it first." : "You already have a deal on this order. Remove it first.");

// ---------------------------------------------------------------- member

export async function addOrderItem(tx: Queryable, userId: string, organizationId: string, input: { kind: "reward" | "deal"; refId: string; locationId: string; idempotencyKey: string }): Promise<{ created: boolean; item: OrderItem }> {
  const member = await memberOf(tx, userId, organizationId);
  // Serializes this member's order changes (both kinds) for the transaction.
  await tx.query("select 1 from togiva.organization_customers where id = $1 for update", [member.id]);
  const key = `${member.id}:${input.idempotencyKey}`;
  return input.kind === "reward" ? holdReward(tx, organizationId, member.id, key, input) : holdDeal(tx, organizationId, member.id, key, input);
}

async function holdReward(tx: Queryable, organizationId: string, memberId: string, key: string, input: { refId: string; locationId: string }) {
  const program = await requireActiveProgram(tx, organizationId);
  const account = await lockAccount(tx, organizationId, memberId, program.id);

  const prior = await tx.query<RedemptionRow>(`${REDEMPTION_SELECT} where rr.organization_id = $1 and rr.idempotency_key = $2`, [organizationId, key]);
  if (prior.rows[0]) {
    const p = prior.rows[0];
    if (p.reward_id !== input.refId || p.location_id !== input.locationId) throw new AppError("idempotency_conflict", "This idempotency key was used for a different item");
    return { created: false, item: rewardItem(p) };
  }
  if (account.status !== "active") throw new AppError("conflict", "This rewards account cannot redeem right now. Contact support.");

  const held = await tx.query<RedemptionRow>(`${REDEMPTION_SELECT} where rr.loyalty_account_id = $1 and rr.status = 'issued'`, [account.id]);
  for (const h of held.rows) {
    if (h.expires_at > new Date()) throw slotTaken("reward");
    await releaseReward(tx, h, "expired");
  }

  await requireParticipatingLocation(tx, organizationId, input.locationId);
  const rr = await tx.query<RewardRow>(`${REWARD_SELECT} where r.id = $1 and r.loyalty_program_id = $2 and r.status = 'active' for update of r`, [input.refId, program.id]);
  const reward = rr.rows[0];
  if (!reward) throw new AppError("not_found", "Reward not found");

  const available = (await balanceOf(tx, account.id)).available;
  const reasons = await rewardEligibility(tx, reward, { account, available, tierRank: await tierRankOf(tx, account.currentTierId), locationId: input.locationId });
  if (reasons.length === 1 && reasons[0] === "insufficient_points") throw new AppError("insufficient_points", "Not enough points for this reward yet", { details: { reasons } });
  if (reasons.length) throw new AppError("reward_unavailable", "This reward is not available to you right now", { details: { reasons } });

  const id = randomUUID();
  if (!(await adjustInventory(tx, reward.id, input.locationId, "reserve"))) throw new AppError("reward_unavailable", "This reward is out of stock", { details: { reasons: ["out_of_stock"] } });
  const cost = Number(reward.points_cost);
  await tx.query(
    `insert into togiva.reward_redemptions (id, organization_id, reward_id, loyalty_account_id, location_id, points_cost, idempotency_key, expires_at)
     values ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(secs => $8))`,
    [id, organizationId, reward.id, account.id, input.locationId, cost, key, reward.redemption_ttl_seconds],
  );
  if (cost > 0) {
    const entryId = await appendLedger(tx, {
      account, entryType: "redeem", points: -cost, sourceType: "reward_redemption", sourceId: id, locationId: input.locationId,
      idempotencyKey: `redeem:${id}`, occurredAt: new Date(), metadata: { rewardId: reward.id },
    });
    await tx.query("update togiva.reward_redemptions set debit_ledger_entry_id = $2 where id = $1", [id, entryId]);
    await tx.query("select togiva.refresh_loyalty_projection($1)", [account.id]);
  }
  await tx.query("select togiva.write_audit($1, 'loyalty.reward_held', 'reward_redemption', $2, $3, $4)",
    [organizationId, id, JSON.stringify({ rewardId: reward.id, pointsCost: cost }), input.locationId]);
  const row = await tx.query<RedemptionRow>(`${REDEMPTION_SELECT} where rr.id = $1`, [id]);
  return { created: true, item: rewardItem(row.rows[0]!) };
}

async function holdDeal(tx: Queryable, organizationId: string, memberId: string, key: string, input: { refId: string; locationId: string }) {
  const prior = await tx.query<DealRedemptionRow>(`${DEAL_REDEMPTION_SELECT} where dr.organization_id = $1 and dr.idempotency_key = $2`, [organizationId, key]);
  if (prior.rows[0]) {
    const p = prior.rows[0];
    if (p.deal_id !== input.refId || p.location_id !== input.locationId) throw new AppError("idempotency_conflict", "This idempotency key was used for a different item");
    return { created: false, item: dealItem(p) };
  }
  const held = await tx.query<DealRedemptionRow>(`${DEAL_REDEMPTION_SELECT} where dr.organization_customer_id = $1 and dr.status = 'held'`, [memberId]);
  for (const h of held.rows) {
    if (h.expires_at > new Date()) throw slotTaken("deal");
    await tx.query("update togiva.deal_redemptions set status = 'expired' where id = $1", [h.id]);
  }

  await requireParticipatingLocation(tx, organizationId, input.locationId);
  const d = await tx.query<DealRow>(`${DEAL_SELECT} where d.id = $1 and d.organization_id = $2 and d.status = 'active' for update of d`, [input.refId, organizationId]);
  const deal = d.rows[0];
  if (!deal) throw new AppError("not_found", "Deal not found");
  const el = await dealEligibility(tx, deal, memberId, input.locationId);
  if (!el.visible) throw new AppError("not_found", "Deal not found");
  if (el.reasons.length) throw new AppError("deal_unavailable", "This deal is not available to you right now", { details: { reasons: el.reasons } });

  const id = randomUUID();
  await tx.query(
    `insert into togiva.deal_redemptions (id, organization_id, deal_id, organization_customer_id, member_deal_id, location_id, idempotency_key, expires_at)
     values ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(secs => $8))`,
    [id, organizationId, deal.id, memberId, el.memberDealId, input.locationId, key, deal.hold_ttl_seconds],
  );
  await tx.query("select togiva.write_audit($1, 'loyalty.deal_held', 'deal_redemption', $2, $3, $4)", [organizationId, id, JSON.stringify({ dealId: deal.id }), input.locationId]);
  const row = await tx.query<DealRedemptionRow>(`${DEAL_REDEMPTION_SELECT} where dr.id = $1`, [id]);
  return { created: true, item: dealItem(row.rows[0]!) };
}

export async function removeOrderItem(tx: Queryable, userId: string, organizationId: string, itemId: string): Promise<void> {
  const member = await memberOf(tx, userId, organizationId);
  const r = await tx.query<RedemptionRow>(
    `${REDEMPTION_SELECT} join togiva.loyalty_accounts a on a.id = rr.loyalty_account_id
      where rr.id = $1 and rr.organization_id = $2 and a.organization_customer_id = $3 for update of rr`,
    [itemId, organizationId, member.id],
  );
  const red = r.rows[0];
  if (red) {
    if (red.status === "completed") throw new AppError("order_item_unavailable", "This reward has already been used");
    if (red.status !== "issued") return;
    await releaseReward(tx, red, "cancelled");
    await tx.query("select togiva.write_audit($1, 'loyalty.reward_released', 'reward_redemption', $2)", [organizationId, red.id]);
    return;
  }
  const d = await tx.query<{ status: string }>(
    "select status from togiva.deal_redemptions where id = $1 and organization_id = $2 and organization_customer_id = $3 for update", [itemId, organizationId, member.id]);
  if (!d.rows[0]) throw new AppError("not_found", "Item not found");
  if (d.rows[0].status === "completed") throw new AppError("order_item_unavailable", "This deal has already been used");
  if (d.rows[0].status !== "held") return;
  await tx.query("update togiva.deal_redemptions set status = 'released' where id = $1", [itemId]);
}

export async function getMemberOrder(tx: Queryable, userId: string, organizationId: string): Promise<MemberOrder> {
  const member = await memberOf(tx, userId, organizationId);
  const r = await tx.query<RedemptionRow>(
    `${REDEMPTION_SELECT} join togiva.loyalty_accounts a on a.id = rr.loyalty_account_id
      where a.organization_customer_id = $1 and rr.status = 'issued' and rr.expires_at > now()`, [member.id]);
  const d = await tx.query<DealRedemptionRow>(`${DEAL_REDEMPTION_SELECT} where dr.organization_customer_id = $1 and dr.status = 'held' and dr.expires_at > now()`, [member.id]);
  return { reward: r.rows[0] ? rewardItem(r.rows[0]) : null, deal: d.rows[0] ? dealItem(d.rows[0]) : null };
}

export async function listRedemptions(tx: Queryable, userId: string, organizationId: string, page: { cursor?: string; limit: number; status?: string }) {
  const member = await memberOf(tx, userId, organizationId);
  const program = await requireActiveProgram(tx, organizationId);
  const account = await findAccount(tx, member.id, program.id);
  if (!account) return { items: [], nextCursor: null };
  const cur = page.cursor ? Buffer.from(page.cursor, "base64url").toString().split("|") : null;
  const r = await tx.query<RedemptionRow>(
    `${REDEMPTION_SELECT}
      where rr.loyalty_account_id = $1 and ($2::text is null or rr.status = $2)
        and ($3::timestamptz is null or (rr.issued_at, rr.id) < ($3, $4::uuid))
      order by rr.issued_at desc, rr.id desc limit $5`,
    [account.id, page.status ?? null, cur?.[0] ?? null, cur?.[1] ?? null, page.limit + 1],
  );
  const rows = r.rows.slice(0, page.limit);
  const items: CustomerRedemption[] = rows.map((x) => ({
    id: x.id, rewardId: x.reward_id, rewardName: x.reward_name, locationId: x.location_id, status: x.status, pointsCost: Number(x.points_cost),
    expiresAt: x.expires_at.toISOString(), completedAt: x.completed_at?.toISOString() ?? null,
  }));
  const last = rows[rows.length - 1];
  return { items, nextCursor: r.rows.length > page.limit && last ? Buffer.from(`${last.issued_at.toISOString()}|${last.id}`).toString("base64url") : null };
}

// ---------------------------------------------------------------- cashier

/** The reservation must be this cashier's, at this store, and still live (or linked within the grace period). */
async function requireCheckout(tx: Queryable, organizationId: string, locationId: string, reservationId: string, userId: string) {
  const r = await tx.query<{ organization_customer_id: string; reserved_by_user_id: string | null; usable: boolean; first_name: string | null; membership_number: string }>(
    `select c.organization_customer_id, c.reserved_by_user_id,
            (c.status = 'reserved' and c.reservation_expires_at > now())
              or (c.status = 'consumed' and c.consumed_at > now() - $4::interval) as usable,
            p.first_name, oc.membership_number
       from togiva.customer_connection_codes c
       join togiva.organization_customers oc on oc.id = c.organization_customer_id
       join togiva.customer_profiles p on p.id = oc.customer_profile_id
      where c.id = $1 and c.organization_id = $2 and c.location_id = $3 and c.reserved_by_user_id is not null`,
    [reservationId, organizationId, locationId, APPLY_GRACE_AFTER_LINK],
  );
  const c = r.rows[0];
  if (!c) throw new AppError("not_found", "Checkout not found");
  if (c.reserved_by_user_id !== userId) throw new AppError("connection_code_not_reserved_by_you", "Another cashier is serving this customer");
  if (!c.usable) throw new AppError("connection_code_reservation_expired", "This checkout has timed out. Look the code up again.");
  return { memberId: c.organization_customer_id, firstName: c.first_name, last4: c.membership_number.slice(-4) };
}

export async function getCheckoutOrder(tx: Queryable, userId: string, organizationId: string, locationId: string, reservationId: string): Promise<CheckoutOrder> {
  const c = await requireCheckout(tx, organizationId, locationId, reservationId, userId);
  const r = await tx.query<RedemptionRow>(
    `${REDEMPTION_SELECT} join togiva.loyalty_accounts a on a.id = rr.loyalty_account_id
      where a.organization_customer_id = $1 and rr.location_id = $2
        and ((rr.status = 'issued' and rr.expires_at > now()) or rr.applied_reservation_id = $3)
      order by rr.issued_at`, [c.memberId, locationId, reservationId]);
  const d = await tx.query<DealRedemptionRow>(
    `${DEAL_REDEMPTION_SELECT} where dr.organization_customer_id = $1 and dr.location_id = $2
        and ((dr.status = 'held' and dr.expires_at > now()) or dr.applied_reservation_id = $3)
      order by dr.held_at`, [c.memberId, locationId, reservationId]);
  return {
    reservationId, customer: { firstName: c.firstName, membershipLast4: c.last4 },
    items: [...r.rows.map((x) => rewardItem(x)), ...d.rows.map((x) => dealItem(x))],
  };
}

export async function applyOrderItem(tx: Queryable, userId: string, organizationId: string, locationId: string, reservationId: string, itemId: string): Promise<OrderItem> {
  const c = await requireCheckout(tx, organizationId, locationId, reservationId, userId);
  const unavailable = (what: string) => new AppError("order_item_unavailable", what);

  const r = await tx.query<RedemptionRow & { organization_customer_id: string }>(
    `select rr.*, rw.name as reward_name, rw.pos_discount_ref, a.organization_customer_id
       from togiva.reward_redemptions rr join togiva.rewards rw on rw.id = rr.reward_id join togiva.loyalty_accounts a on a.id = rr.loyalty_account_id
      where rr.id = $1 and rr.organization_id = $2 for update of rr`, [itemId, organizationId]);
  const red = r.rows[0];
  if (red) {
    if (red.organization_customer_id !== c.memberId) throw new AppError("not_found", "Item not found");
    if (red.location_id !== locationId) throw unavailable("This reward was added for a different store");
    if (red.status === "completed") throw unavailable("This reward has already been used");
    if (red.status !== "issued" || red.expires_at <= new Date()) throw unavailable("This reward is no longer on the customer's order");
    await tx.query(
      "update togiva.reward_redemptions set status = 'completed', completed_at = now(), completed_by = $2, applied_reservation_id = $3 where id = $1",
      [red.id, userId, reservationId]);
    await adjustInventory(tx, red.reward_id, red.location_id, "redeem");
    await tx.query("select togiva.write_audit($1, 'loyalty.reward_applied', 'reward_redemption', $2, '{}'::jsonb, $3)", [organizationId, red.id, locationId]);
    const done = await tx.query<RedemptionRow>(`${REDEMPTION_SELECT} where rr.id = $1`, [red.id]);
    return rewardItem(done.rows[0]!);
  }

  const d = await tx.query<DealRedemptionRow>(`${DEAL_REDEMPTION_SELECT} where dr.id = $1 and dr.organization_id = $2 for update of dr`, [itemId, organizationId]);
  const dr = d.rows[0];
  if (!dr || dr.organization_customer_id !== c.memberId) throw new AppError("not_found", "Item not found");
  if (dr.location_id !== locationId) throw unavailable("This deal was added for a different store");
  if (dr.status === "completed") throw unavailable("This deal has already been used");
  if (dr.status !== "held" || dr.expires_at <= new Date()) throw unavailable("This deal is no longer on the customer's order");
  await tx.query(
    "update togiva.deal_redemptions set status = 'completed', completed_at = now(), completed_by = $2, applied_reservation_id = $3 where id = $1",
    [dr.id, userId, reservationId]);
  if (dr.member_deal_id) await tx.query("update togiva.member_deals set status = 'used', used_at = now() where id = $1", [dr.member_deal_id]);
  await tx.query("select togiva.write_audit($1, 'loyalty.deal_applied', 'deal_redemption', $2, '{}'::jsonb, $3)", [organizationId, dr.id, locationId]);
  const done = await tx.query<DealRedemptionRow>(`${DEAL_REDEMPTION_SELECT} where dr.id = $1`, [dr.id]);
  return dealItem(done.rows[0]!);
}

/** Job 'loyalty.redemptions.sweep' (every minute): ends lapsed holds and expires unused sign-up gifts. */
export const sweepExpiredHolds: JobHandler = async (tx) => {
  const r = await tx.query<RedemptionRow>(
    "select * from togiva.reward_redemptions where status = 'issued' and expires_at <= now() order by expires_at limit 500 for update skip locked");
  for (const red of r.rows) await releaseReward(tx, red, "expired");
  await tx.query("update togiva.deal_redemptions set status = 'expired' where status = 'held' and expires_at <= now()");
  // A gift held on an order at the moment it lapses can still be applied until that hold ends.
  await tx.query(
    `update togiva.member_deals m set status = 'expired' where m.status = 'available' and m.expires_at <= now()
       and not exists (select 1 from togiva.deal_redemptions dr where dr.member_deal_id = m.id and dr.status = 'held')`);
};
