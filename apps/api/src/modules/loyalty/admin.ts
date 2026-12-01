import { isPgError, PgErrorCode, type Queryable } from "@togiva/database";
import {
  dealProblems, LoyaltyProgramVersionConfig,
  type DealAdmin, type DealFields, type DealPatch, type LoyaltyProgramAdmin, type RewardAdmin, type RewardPatch, type UpdateProgramSettingsRequest,
} from "@togiva/shared-types";
import { AppError } from "../../errors.js";
import { DEAL_SELECT, type DealRow } from "./deals.js";
import { requireActiveProgram } from "./program.js";

/*
 * Corporate administration of the rewards program: the settings members earn
 * under, the reward menu and the deals. Every change is audited. Program
 * settings are never edited in place: saving publishes a new version, so a
 * purchase reported late still earns under the rules that applied when it
 * happened.
 */

type Ctx = { userId: string };
const audit = (tx: Queryable, organizationId: string, action: string, entity: string, id: string, details: object) =>
  tx.query("select togiva.write_audit($1, $2, $3, $4, $5, null)", [organizationId, action, entity, id, JSON.stringify(details)]);

/** Base-rate rules with no conditions are what the settings screen edits; everything else carries over. */
const isPlainBaseRate = (r: { rule_type: string; conditions: unknown }) =>
  r.rule_type === "base_rate" && (!r.conditions || Object.keys(r.conditions as object).length === 0);

// ---- Program settings --------------------------------------------------------

export async function getProgramSettings(tx: Queryable, organizationId: string): Promise<{ program: LoyaltyProgramAdmin | null }> {
  const p = await tx.query<{ id: string; name: string; status: LoyaltyProgramAdmin["status"]; currency: string }>(
    `select id, name, status, currency from togiva.loyalty_programs where organization_id = $1
      order by (status = 'active') desc, created_at desc limit 1`, [organizationId]);
  const program = p.rows[0];
  if (!program) return { program: null };
  const v = await tx.query<{ id: string; version: number; config: unknown; published_at: Date | null }>(
    `select id, version, config, published_at from togiva.loyalty_program_versions
      where loyalty_program_id = $1 and status = 'published' and (effective_from is null or effective_from <= now()) and (effective_to is null or effective_to > now())
      order by version desc limit 1`, [program.id]);
  const version = v.rows[0];
  if (!version) return { program: null };
  const config = LoyaltyProgramVersionConfig.parse(version.config);
  const rules = await tx.query<{ rule_type: string; conditions: unknown; points_per_unit: string | null; priority: number; status: string }>(
    "select rule_type, conditions, points_per_unit, priority, status from togiva.loyalty_earning_rules where program_version_id = $1 order by priority", [version.id]);
  const base = rules.rows.find((r) => r.status === "active" && isPlainBaseRate(r) && r.points_per_unit !== null);
  const tiers = await tx.query<{ n: number }>("select count(*)::int as n from togiva.loyalty_tiers where program_version_id = $1", [version.id]);
  return {
    program: {
      id: program.id, status: program.status, currency: program.currency, version: version.version, publishedAt: version.published_at?.toISOString() ?? null,
      settings: {
        name: program.name,
        pointsPerUnit: base ? Number(base.points_per_unit) : 0,
        rounding: config.rounding,
        eligibleAmountInclude: config.eligibleAmount.include,
        pendingPeriodSeconds: config.pendingPeriodSeconds,
        inactivityExpiryMonths: config.inactivityExpiryMonths ?? null,
        pointsExpireAfterMonths: config.pointsExpireAfterMonths,
      },
      otherRuleCount: rules.rows.filter((r) => !isPlainBaseRate(r)).length,
      tierCount: tiers.rows[0]!.n,
    },
  };
}

export async function updateProgramSettings(tx: Queryable, ctx: Ctx, organizationId: string, input: UpdateProgramSettingsRequest): Promise<LoyaltyProgramAdmin> {
  // One writer at a time per organization, so two saves can't publish the same version number.
  await tx.query("select pg_advisory_xact_lock(hashtextextended('loyalty-program:' || $1, 0))", [organizationId]);
  let program = (await tx.query<{ id: string; currency: string }>(
    "select id, currency from togiva.loyalty_programs where organization_id = $1 and status = 'active' for update", [organizationId])).rows[0];
  if (program && program.currency !== input.currency) {
    throw new AppError("validation_failed", `The program's currency is ${program.currency} and can't be changed`);
  }
  if (!program) {
    program = (await tx.query<{ id: string; currency: string }>(
      "insert into togiva.loyalty_programs (organization_id, name, status, currency) values ($1, $2, 'active', $3) returning id, currency",
      [organizationId, input.name, input.currency])).rows[0]!;
  } else {
    await tx.query("update togiva.loyalty_programs set name = $2 where id = $1", [program.id, input.name]);
  }

  const prev = (await tx.query<{ id: string; version: number; config: unknown }>(
    `select id, version, config from togiva.loyalty_program_versions
      where loyalty_program_id = $1 and status = 'published' order by version desc limit 1`, [program.id])).rows[0];
  const prevConfig = prev ? LoyaltyProgramVersionConfig.parse(prev.config) : null;
  const config: LoyaltyProgramVersionConfig = LoyaltyProgramVersionConfig.parse({
    eligibleAmount: {
      include: input.eligibleAmountInclude,
      excludeProductRefs: prevConfig?.eligibleAmount.excludeProductRefs ?? [],
      excludeCategories: prevConfig?.eligibleAmount.excludeCategories ?? [],
    },
    rounding: input.rounding,
    pointsExpireAfterMonths: input.pointsExpireAfterMonths,
    inactivityExpiryMonths: input.inactivityExpiryMonths,
    qualification: prevConfig?.qualification ?? { metric: "qualifying_spend", period: "calendar_year" },
    pendingPeriodSeconds: input.pendingPeriodSeconds,
    earningLocations: prevConfig?.earningLocations ?? "all_participating",
  });

  const next = (await tx.query<{ n: number }>(
    "select coalesce(max(version), 0) + 1 as n from togiva.loyalty_program_versions where loyalty_program_id = $1", [program.id])).rows[0]!.n;
  // The old version stops applying at the same instant the new one starts.
  await tx.query(
    `update togiva.loyalty_program_versions set status = 'retired', effective_to = now()
      where loyalty_program_id = $1 and status = 'published'`, [program.id]);
  const versionId = (await tx.query<{ id: string }>(
    `insert into togiva.loyalty_program_versions
       (organization_id, loyalty_program_id, version, status, config, effective_from, created_by, published_by, published_at)
     values ($1, $2, $3, 'published', $4, now(), $5, $5, now()) returning id`,
    [organizationId, program.id, next, JSON.stringify(config), ctx.userId])).rows[0]!.id;

  if (prev) {
    await tx.query(
      `insert into togiva.loyalty_tiers (organization_id, program_version_id, rank, name, description, qualification_metric, qualification_threshold, earning_multiplier, benefits)
       select organization_id, $2, rank, name, description, qualification_metric, qualification_threshold, earning_multiplier, benefits
         from togiva.loyalty_tiers where program_version_id = $1`, [prev.id, versionId]);
    await tx.query(
      `insert into togiva.loyalty_earning_rules
         (organization_id, program_version_id, rule_type, name, priority, points_per_unit, multiplier, bonus_points, conditions, starts_at, ends_at, campaign_id, status)
       select organization_id, $2, rule_type, name, priority, points_per_unit, multiplier, bonus_points, conditions, starts_at, ends_at, campaign_id, status
         from togiva.loyalty_earning_rules
        where program_version_id = $1 and not (rule_type = 'base_rate' and conditions = '{}'::jsonb)`, [prev.id, versionId]);
  }
  await tx.query(
    `insert into togiva.loyalty_earning_rules (organization_id, program_version_id, rule_type, name, priority, points_per_unit)
     values ($1, $2, 'base_rate', 'Points per purchase', 100, $3)`, [organizationId, versionId, input.pointsPerUnit]);

  await audit(tx, organizationId, "loyalty.program_published", "loyalty_program_version", versionId, { version: next, settings: input });
  const out = (await getProgramSettings(tx, organizationId)).program;
  if (!out) throw new Error("published program version not visible");
  return out;
}

// ---- Reward menu -------------------------------------------------------------

interface RewardRow {
  id: string; name: string; description: string | null; category: RewardAdmin["category"]; points_cost: string; status: RewardAdmin["status"];
  image_ref: string | null; pos_discount_ref: string | null; available_from: Date | null; available_until: Date | null;
  per_customer_limit: number | null; per_customer_limit_period: RewardAdmin["perCustomerLimitPeriod"]; redemption_ttl_seconds: number;
  updated_at: Date; location_ids: string[] | null;
}

const REWARD_SELECT = `select r.*, case when r.all_participating_locations then null
    else coalesce((select array_agg(e.location_id order by e.location_id) from togiva.reward_location_eligibility e where e.reward_id = r.id), '{}') end as location_ids
  from togiva.rewards r`;

const rewardAdmin = (r: RewardRow): RewardAdmin => ({
  id: r.id, name: r.name, description: r.description, category: r.category, pointsCost: Number(r.points_cost), status: r.status,
  imageRef: r.image_ref, posDiscountRef: r.pos_discount_ref, availableFrom: r.available_from?.toISOString() ?? null, availableUntil: r.available_until?.toISOString() ?? null,
  locationIds: r.location_ids, perCustomerLimit: r.per_customer_limit, perCustomerLimitPeriod: r.per_customer_limit_period,
  holdTtlSeconds: r.redemption_ttl_seconds, updatedAt: r.updated_at.toISOString(),
});

export async function listRewardCatalog(tx: Queryable, organizationId: string): Promise<{ items: RewardAdmin[] }> {
  const r = await tx.query<RewardRow>(`${REWARD_SELECT} where r.organization_id = $1 order by (r.status = 'retired'), r.points_cost, r.name`, [organizationId]);
  return { items: r.rows.map(rewardAdmin) };
}

async function rewardById(tx: Queryable, organizationId: string, id: string, lock = false): Promise<RewardAdmin> {
  const r = await tx.query<RewardRow>(`${REWARD_SELECT} where r.id = $1 and r.organization_id = $2${lock ? " for update of r" : ""}`, [id, organizationId]);
  if (!r.rows[0]) throw new AppError("not_found", "Reward not found");
  return rewardAdmin(r.rows[0]);
}

function checkWindow(from: string | null, until: string | null) {
  if (from && until && Date.parse(until) <= Date.parse(from)) throw new AppError("validation_failed", "The end must be after the start");
}

async function setLocations(tx: Queryable, table: "reward_location_eligibility" | "deal_location_eligibility", key: "reward_id" | "deal_id", organizationId: string, id: string, locationIds: string[] | null) {
  await tx.query(`delete from togiva.${table} where ${key} = $1`, [id]);
  if (!locationIds?.length) return;
  try {
    await tx.query(
      `insert into togiva.${table} (organization_id, ${key}, location_id) select $1, $2, unnest($3::uuid[])`,
      [organizationId, id, [...new Set(locationIds)]]);
  } catch (e) {
    if (isPgError(e, PgErrorCode.foreignKeyViolation)) throw new AppError("validation_failed", "Unknown store in locationIds");
    throw e;
  }
}

type RewardValues = Required<RewardPatch>;

async function writeReward(tx: Queryable, organizationId: string, id: string, v: RewardValues) {
  checkWindow(v.availableFrom, v.availableUntil);
  await tx.query(
    `update togiva.rewards set name = $3, description = $4, category = $5, points_cost = $6, status = $7, image_ref = $8, pos_discount_ref = $9,
            available_from = $10, available_until = $11, all_participating_locations = $12, per_customer_limit = $13,
            per_customer_limit_period = $14, redemption_ttl_seconds = $15
      where id = $1 and organization_id = $2`,
    [id, organizationId, v.name, v.description, v.category, v.pointsCost, v.status, v.imageRef, v.posDiscountRef,
      v.availableFrom, v.availableUntil, v.locationIds === null, v.perCustomerLimit, v.perCustomerLimit === null ? null : (v.perCustomerLimitPeriod ?? "lifetime"), v.holdTtlSeconds]);
  await setLocations(tx, "reward_location_eligibility", "reward_id", organizationId, id, v.locationIds);
}

export async function createReward(tx: Queryable, ctx: Ctx, organizationId: string, input: RewardValues): Promise<RewardAdmin> {
  const program = await requireActiveProgram(tx, organizationId);
  const id = (await tx.query<{ id: string }>(
    "insert into togiva.rewards (organization_id, loyalty_program_id, name, category, points_cost) values ($1, $2, $3, $4, $5) returning id",
    [organizationId, program.id, input.name, input.category, input.pointsCost])).rows[0]!.id;
  await writeReward(tx, organizationId, id, input);
  await audit(tx, organizationId, "loyalty.reward_created", "reward", id, { name: input.name, pointsCost: input.pointsCost, status: input.status });
  return rewardById(tx, organizationId, id);
}

export async function updateReward(tx: Queryable, ctx: Ctx, organizationId: string, rewardId: string, patch: RewardPatch): Promise<RewardAdmin> {
  const current = await rewardById(tx, organizationId, rewardId, true);
  const { id: _id, updatedAt: _u, ...base } = current;
  await writeReward(tx, organizationId, rewardId, { ...base, ...patch } as RewardValues);
  await audit(tx, organizationId, "loyalty.reward_updated", "reward", rewardId, { changes: patch });
  return rewardById(tx, organizationId, rewardId);
}

// ---- Deals -------------------------------------------------------------------

const dealAdmin = (d: DealRow & { updated_at: Date }): DealAdmin => ({
  id: d.id, name: d.name, description: d.description, imageRef: d.image_ref, dealType: d.deal_type,
  amountMinor: d.amount_minor === null ? null : Number(d.amount_minor), percentOff: d.percent_off === null ? null : Number(d.percent_off),
  currency: d.currency, minPurchaseMinor: Number(d.min_purchase_minor), audience: d.audience, validDaysAfterJoin: d.valid_days_after_join,
  perCustomerLimit: d.per_customer_limit, perCustomerLimitPeriod: d.per_customer_limit_period,
  startsAt: d.starts_at?.toISOString() ?? null, endsAt: d.ends_at?.toISOString() ?? null, locationIds: d.location_ids,
  holdTtlSeconds: d.hold_ttl_seconds, posDiscountRef: d.pos_discount_ref, status: d.status as DealAdmin["status"], updatedAt: d.updated_at.toISOString(),
});

export async function listDealCatalog(tx: Queryable, organizationId: string): Promise<{ items: DealAdmin[] }> {
  const r = await tx.query<DealRow & { updated_at: Date }>(
    `${DEAL_SELECT} where d.organization_id = $1 order by (d.status = 'retired'), d.audience desc, d.ends_at nulls last, d.name`, [organizationId]);
  return { items: r.rows.map(dealAdmin) };
}

async function dealById(tx: Queryable, organizationId: string, id: string, lock = false): Promise<DealAdmin> {
  const r = await tx.query<DealRow & { updated_at: Date }>(`${DEAL_SELECT} where d.id = $1 and d.organization_id = $2${lock ? " for update of d" : ""}`, [id, organizationId]);
  if (!r.rows[0]) throw new AppError("not_found", "Deal not found");
  return dealAdmin(r.rows[0]);
}

async function writeDeal(tx: Queryable, organizationId: string, id: string, v: DealFields) {
  const problems = dealProblems(v);
  if (problems.length) throw new AppError("validation_failed", problems.join("; "));
  // Only the terms that apply to the deal type are kept.
  const amount = v.dealType === "fixed_price" || v.dealType === "amount_off" ? v.amountMinor : null;
  const percent = v.dealType === "percent_off" ? v.percentOff : null;
  await tx.query(
    `update togiva.deals set name = $3, description = $4, image_ref = $5, deal_type = $6, amount_minor = $7, percent_off = $8, currency = $9,
            min_purchase_minor = $10, audience = $11, valid_days_after_join = $12, per_customer_limit = $13, per_customer_limit_period = $14,
            starts_at = $15, ends_at = $16, all_participating_locations = $17, hold_ttl_seconds = $18, pos_discount_ref = $19, status = $20
      where id = $1 and organization_id = $2`,
    [id, organizationId, v.name, v.description, v.imageRef, v.dealType, amount, percent, v.currency, v.minPurchaseMinor, v.audience,
      v.audience === "new_members" ? v.validDaysAfterJoin : null, v.perCustomerLimit, v.perCustomerLimit === null ? null : (v.perCustomerLimitPeriod ?? "lifetime"),
      v.startsAt, v.endsAt, v.locationIds === null, v.holdTtlSeconds, v.posDiscountRef, v.status]);
  await setLocations(tx, "deal_location_eligibility", "deal_id", organizationId, id, v.locationIds);
}

export async function createDeal(tx: Queryable, ctx: Ctx, organizationId: string, input: DealFields): Promise<DealAdmin> {
  const problems = dealProblems(input);
  if (problems.length) throw new AppError("validation_failed", problems.join("; "));
  // Inserted as a draft placeholder satisfying the table checks, then written in full.
  const id = (await tx.query<{ id: string }>(
    "insert into togiva.deals (organization_id, name, deal_type, status) values ($1, $2, 'free_item', 'draft') returning id", [organizationId, input.name])).rows[0]!.id;
  await writeDeal(tx, organizationId, id, input);
  await audit(tx, organizationId, "loyalty.deal_created", "deal", id, { name: input.name, audience: input.audience, status: input.status });
  return dealById(tx, organizationId, id);
}

export async function updateDeal(tx: Queryable, ctx: Ctx, organizationId: string, dealId: string, patch: DealPatch): Promise<DealAdmin> {
  const current = await dealById(tx, organizationId, dealId, true);
  const { id: _id, updatedAt: _u, ...base } = current;
  await writeDeal(tx, organizationId, dealId, { ...base, ...patch } as DealFields);
  await audit(tx, organizationId, "loyalty.deal_updated", "deal", dealId, { changes: patch });
  return dealById(tx, organizationId, dealId);
}
