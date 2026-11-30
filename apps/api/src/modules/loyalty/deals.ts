import type { Queryable } from "@togiva/database";
import type { DealSummary } from "@togiva/shared-types";
import { memberOf } from "./program.js";

/*
 * Deals: limited-time offers that cost no points, set up by the organization.
 * 'all_members' deals are open to every member while they run.
 * 'new_members' deals are granted once at enrollment (the sign-up gift) and
 * are usable for valid_days_after_join days.
 */

export interface DealRow {
  id: string; organization_id: string; name: string; description: string | null; image_ref: string | null;
  deal_type: "free_item" | "fixed_price" | "amount_off" | "percent_off"; amount_minor: string | null; percent_off: string | null; currency: string | null;
  min_purchase_minor: string; audience: "all_members" | "new_members"; valid_days_after_join: number | null;
  per_customer_limit: number | null; per_customer_limit_period: "day" | "week" | "month" | "year" | "lifetime" | null;
  starts_at: Date | null; ends_at: Date | null; hold_ttl_seconds: number; pos_discount_ref: string | null; status: string;
  location_ids: string[] | null;
}

export const DEAL_SELECT = `select d.*, case when d.all_participating_locations then null
    else coalesce((select array_agg(e.location_id order by e.location_id) from togiva.deal_location_eligibility e where e.deal_id = d.id), '{}') end as location_ids
  from togiva.deals d`;

type Reason = NonNullable<DealSummary["eligibility"]>["reasons"][number];

/**
 * Per-member eligibility. `visible` is false for a sign-up gift this member
 * was never granted. `expiresAt` is when this member loses it.
 */
export async function dealEligibility(tx: Queryable, deal: DealRow, memberId: string, locationId?: string, now = new Date()) {
  const reasons: Reason[] = [];
  let memberDealId: string | null = null;
  let expiresAt = deal.ends_at;
  if (deal.audience === "new_members") {
    const g = await tx.query<{ id: string; status: string; expires_at: Date }>(
      "select id, status, expires_at from togiva.member_deals where deal_id = $1 and organization_customer_id = $2", [deal.id, memberId]);
    const grant = g.rows[0];
    if (!grant) return { visible: false, reasons, memberDealId, expiresAt };
    memberDealId = grant.id;
    expiresAt = expiresAt && expiresAt < grant.expires_at ? expiresAt : grant.expires_at;
    if (grant.status === "used") reasons.push("already_used");
    else if (grant.status === "expired" || grant.expires_at <= now) reasons.push("expired");
  }
  if (deal.starts_at && deal.starts_at > now) reasons.push("not_yet_available");
  if (deal.ends_at && deal.ends_at <= now && !reasons.includes("expired")) reasons.push("expired");
  if (locationId && deal.location_ids && !deal.location_ids.includes(locationId)) reasons.push("not_available_at_location");
  if (deal.per_customer_limit !== null) {
    const since = deal.per_customer_limit_period === "lifetime" || !deal.per_customer_limit_period ? null : `1 ${deal.per_customer_limit_period}`;
    const used = await tx.query<{ n: number }>(
      `select count(*)::int as n from togiva.deal_redemptions where organization_customer_id = $1 and deal_id = $2 and status in ('held', 'completed')
         and ($3::interval is null or held_at > now() - $3::interval)`,
      [memberId, deal.id, since],
    );
    if (used.rows[0]!.n >= deal.per_customer_limit) reasons.push("limit_reached");
  }
  return { visible: true, reasons, memberDealId, expiresAt };
}

export function dealSummary(d: DealRow, el: { reasons: Reason[]; expiresAt: Date | null }): DealSummary {
  return {
    id: d.id, name: d.name, description: d.description, imageRef: d.image_ref, dealType: d.deal_type,
    amountMinor: d.amount_minor === null ? null : Number(d.amount_minor), percentOff: d.percent_off === null ? null : Number(d.percent_off),
    currency: d.currency, minPurchaseMinor: Number(d.min_purchase_minor), welcomeGift: d.audience === "new_members",
    expiresAt: el.expiresAt?.toISOString() ?? null, locationIds: d.location_ids,
    eligibility: { eligible: el.reasons.length === 0, reasons: el.reasons },
  };
}

/** Running deals and the member's own live sign-up gifts, ending soonest first. */
export async function listDeals(tx: Queryable, userId: string, organizationId: string, q: { locationId?: string }): Promise<{ items: DealSummary[] }> {
  const member = await memberOf(tx, userId, organizationId);
  const r = await tx.query<DealRow>(
    `${DEAL_SELECT}
      where d.organization_id = $1 and d.status = 'active' and (d.ends_at is null or d.ends_at > now())
        and (d.audience = 'all_members' or exists (
              select 1 from togiva.member_deals m where m.deal_id = d.id and m.organization_customer_id = $2 and m.status = 'available' and m.expires_at > now()))`,
    [organizationId, member.id],
  );
  const items: DealSummary[] = [];
  for (const d of r.rows) {
    const el = await dealEligibility(tx, d, member.id, q.locationId);
    if (el.visible) items.push(dealSummary(d, el));
  }
  const end = (x: DealSummary) => (x.expiresAt ? Date.parse(x.expiresAt) : Number.POSITIVE_INFINITY);
  items.sort((a, b) => end(a) - end(b) || a.name.localeCompare(b.name));
  return { items };
}

/** Grants every running sign-up gift to a member who just joined. Idempotent. */
export async function grantWelcomeDeals(tx: Queryable, organizationId: string, organizationCustomerId: string): Promise<void> {
  await tx.query(
    `insert into togiva.member_deals (organization_id, deal_id, organization_customer_id, expires_at)
     select d.organization_id, d.id, $2, now() + make_interval(days => d.valid_days_after_join)
       from togiva.deals d
      where d.organization_id = $1 and d.audience = 'new_members' and d.status = 'active'
        and (d.starts_at is null or d.starts_at <= now()) and (d.ends_at is null or d.ends_at > now())
     on conflict (deal_id, organization_customer_id) do nothing`,
    [organizationId, organizationCustomerId],
  );
}
