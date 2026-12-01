import { z } from "zod";

export const LedgerEntryType = z.enum(["earn", "bonus", "redeem", "redeem_reversal", "refund_reversal", "void_reversal", "adjustment", "expiration"]);
export type LedgerEntryType = z.infer<typeof LedgerEntryType>;

export const EligibleAmountComponent = z.enum(["subtotal", "discount", "tax", "tip", "service_charge", "fee"]);

/**
 * Stored in loyalty_program_versions.config. Every value is configured by the
 * organization; nothing here is a business default for any specific client.
 */
export const LoyaltyProgramVersionConfig = z.object({
  /** Which transaction components count toward eligible spend. */
  eligibleAmount: z.object({
    include: z.array(EligibleAmountComponent).min(1),
    excludeProductRefs: z.array(z.string()).default([]),
    excludeCategories: z.array(z.string()).default([]),
  }),
  rounding: z.enum(["floor", "round", "ceil"]),
  /** Points expire this many months after being earned; null = never. */
  pointsExpireAfterMonths: z.number().int().positive().nullable(),
  /** The whole available balance expires after this many months without a purchase; null or absent = never. */
  inactivityExpiryMonths: z.number().int().positive().nullable().optional(),
  qualification: z.object({
    metric: z.enum(["qualifying_spend", "qualifying_visits", "qualifying_points"]),
    period: z.enum(["calendar_year", "rolling_12_months", "lifetime"]),
  }),
  /** Seconds after purchase before points become available (refund window); 0 = immediately. */
  pendingPeriodSeconds: z.number().int().nonnegative(),
  /** Which locations' purchases earn; "all_participating" or explicit list. */
  earningLocations: z.union([z.literal("all_participating"), z.array(z.uuid())]),
});
export type LoyaltyProgramVersionConfig = z.infer<typeof LoyaltyProgramVersionConfig>;

// ---- API DTOs (wallet, activity, rewards). Contracts are fixed now; the
// loyalty engine implementing them is Phase 4. -------------------------------

export const TierSummary = z.object({
  id: z.uuid(),
  rank: z.number().int().positive(),
  name: z.string(),
  description: z.string().nullable(),
  qualificationMetric: z.enum(["qualifying_spend", "qualifying_visits", "qualifying_points"]),
  qualificationThreshold: z.number().int().nonnegative(),
});
export type TierSummary = z.infer<typeof TierSummary>;

export const Wallet = z.object({
  organizationCustomerId: z.uuid(),
  membershipNumber: z.string(),
  availablePoints: z.number().int().nonnegative(),
  /** Earned but not yet available (pending POS confirmation or refund window). */
  pendingPoints: z.number().int().nonnegative(),
  currentTier: TierSummary.nullable(),
  nextTier: TierSummary.nullable(),
  qualification: z.object({
    metric: z.enum(["qualifying_spend", "qualifying_visits", "qualifying_points"]),
    periodStart: z.iso.date(),
    periodEnd: z.iso.date().nullable(),
    progress: z.number().int().nonnegative(),
    nextThreshold: z.number().int().nonnegative().nullable(),
  }),
  nextReward: z.object({ rewardId: z.uuid(), name: z.string(), pointsCost: z.number().int(), pointsNeeded: z.number().int().nonnegative() }).nullable(),
  /** "finalized" once all pending POS events are processed. */
  dataStatus: z.enum(["current", "pending_updates"]),
});
export type Wallet = z.infer<typeof Wallet>;

export const ActivityItem = z.object({
  id: z.string(),
  kind: z.enum(["purchase_pending", "purchase_earned", "bonus", "redemption", "reversal", "adjustment", "expiration"]),
  occurredAt: z.iso.datetime({ offset: true }),
  location: z.object({ id: z.uuid(), name: z.string() }).nullable(),
  eligibleAmount: z.object({ amountMinor: z.number().int(), currency: z.string() }).nullable(),
  points: z.number().int(),
  bonusPoints: z.number().int(),
  description: z.string(),
});
export type ActivityItem = z.infer<typeof ActivityItem>;

export const RewardCategory = z.enum(["food", "drink", "side", "upgrade", "discount", "merchandise", "birthday", "exclusive", "limited_time", "surprise"]);

export const RewardSummary = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string().nullable(),
  category: RewardCategory,
  pointsCost: z.number().int().nonnegative(),
  imageRef: z.string().nullable(),
  availableFrom: z.iso.datetime({ offset: true }).nullable(),
  availableUntil: z.iso.datetime({ offset: true }).nullable(),
  minTierRank: z.number().int().nullable(),
  /** null = every participating location */
  locationIds: z.array(z.uuid()).nullable(),
  /** Evaluated server-side for the calling customer. */
  eligibility: z.object({ eligible: z.boolean(), reasons: z.array(z.enum(["insufficient_points", "tier_required", "not_available_at_location", "limit_reached", "out_of_stock", "not_yet_available", "expired"])) }).nullable(),
});
export type RewardSummary = z.infer<typeof RewardSummary>;

// ---- Phase 4: engine inputs and staff/customer loyalty DTOs ----------------

/**
 * loyalty_earning_rules.conditions. Every condition present must hold for the
 * rule to apply. All values are organization configuration.
 */
export const EarningRuleConditions = z.object({
  locationIds: z.array(z.uuid()).optional(),
  regionIds: z.array(z.uuid()).optional(),
  tierRanks: z.array(z.number().int().positive()).optional(),
  productRefs: z.array(z.string()).optional(),
  categories: z.array(z.string()).optional(),
  minEligibleMinor: z.number().int().nonnegative().optional(),
  /** 0 = Sunday … 6 = Saturday, evaluated in the location's time zone. */
  daysOfWeek: z.array(z.number().int().min(0).max(6)).optional(),
  /** visit_bonus: award on every Nth qualifying visit within the qualification period. */
  everyNthVisit: z.number().int().positive().optional(),
});
export type EarningRuleConditions = z.infer<typeof EarningRuleConditions>;

export const RedemptionStatus = z.enum(["issued", "completed", "expired", "cancelled", "reversed"]);

/** A past or current reward redemption, for the member's history. */
export const CustomerRedemption = z.object({
  id: z.uuid(),
  rewardId: z.uuid(),
  rewardName: z.string(),
  locationId: z.uuid(),
  status: RedemptionStatus,
  pointsCost: z.number().int(),
  expiresAt: z.iso.datetime({ offset: true }),
  completedAt: z.iso.datetime({ offset: true }).nullable(),
});
export type CustomerRedemption = z.infer<typeof CustomerRedemption>;

// ---- Deals and the order carried on the four-digit code ---------------------

export const DealType = z.enum(["free_item", "fixed_price", "amount_off", "percent_off"]);
export const DealIneligibility = z.enum(["not_available_at_location", "limit_reached", "not_yet_available", "expired", "already_used"]);

/** A deal as the member sees it. Deals cost no points. */
export const DealSummary = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string().nullable(),
  imageRef: z.string().nullable(),
  dealType: DealType,
  amountMinor: z.number().int().nullable(),
  percentOff: z.number().nullable(),
  currency: z.string().nullable(),
  minPurchaseMinor: z.number().int(),
  /** True for a gift granted at sign-up. */
  welcomeGift: z.boolean(),
  /** When this member can no longer use it (deal end, or gift expiry). */
  expiresAt: z.iso.datetime({ offset: true }).nullable(),
  locationIds: z.array(z.uuid()).nullable(),
  eligibility: z.object({ eligible: z.boolean(), reasons: z.array(DealIneligibility) }).nullable(),
});
export type DealSummary = z.infer<typeof DealSummary>;

export const OrderItemKind = z.enum(["reward", "deal"]);

/** A reward or deal held on the member's order until a cashier applies it. */
export const OrderItem = z.object({
  id: z.uuid(),
  kind: OrderItemKind,
  /** The reward or deal id. */
  refId: z.uuid(),
  name: z.string(),
  locationId: z.uuid(),
  status: z.enum(["held", "applied", "released", "expired"]),
  /** Points held for a reward; 0 for a deal. */
  pointsCost: z.number().int(),
  holdExpiresAt: z.iso.datetime({ offset: true }),
  appliedAt: z.iso.datetime({ offset: true }).nullable(),
  /** Deal terms the cashier needs. Null for rewards. */
  deal: z.object({ dealType: DealType, amountMinor: z.number().int().nullable(), percentOff: z.number().nullable(), currency: z.string().nullable(), minPurchaseMinor: z.number().int() }).nullable(),
  /** POS discount or item reference configured by the organization. */
  posDiscountRef: z.string().nullable(),
});
export type OrderItem = z.infer<typeof OrderItem>;

/** What the member has on their order: at most one reward and one deal. */
export const MemberOrder = z.object({
  reward: OrderItem.nullable(),
  deal: OrderItem.nullable(),
});
export type MemberOrder = z.infer<typeof MemberOrder>;

export const AddOrderItemRequest = z.object({
  kind: OrderItemKind,
  /** The reward or deal id. */
  refId: z.uuid(),
  locationId: z.uuid(),
  idempotencyKey: z.string().min(8).max(128),
});
export type AddOrderItemRequest = z.infer<typeof AddOrderItemRequest>;

/** What the cashier sees for the identified member: held items at this store only. */
export const CheckoutOrder = z.object({
  reservationId: z.uuid(),
  customer: z.object({ firstName: z.string().nullable(), membershipLast4: z.string() }),
  items: z.array(OrderItem),
});
export type CheckoutOrder = z.infer<typeof CheckoutOrder>;

export const AdjustmentRequestInput = z.object({
  organizationCustomerId: z.uuid(),
  locationId: z.uuid().optional(),
  points: z.number().int().refine((n) => n !== 0, "points must not be zero"),
  qualifyingAmountMinor: z.number().int().default(0),
  reason: z.string().trim().min(5).max(500),
  supportCaseId: z.uuid().optional(),
});

export const AdjustmentDecisionInput = z.object({
  decision: z.enum(["approve", "reject"]),
  note: z.string().max(500).optional(),
});

export const AdjustmentRequestSummary = z.object({
  id: z.uuid(),
  organizationCustomerId: z.uuid(),
  membershipNumber: z.string(),
  locationId: z.uuid().nullable(),
  points: z.number().int(),
  qualifyingAmountMinor: z.number().int(),
  reason: z.string(),
  status: z.enum(["pending", "approved", "rejected", "applied"]),
  requestedBy: z.uuid(),
  reviewedBy: z.uuid().nullable(),
  reviewedAt: z.iso.datetime({ offset: true }).nullable(),
  ledgerEntryId: z.string().nullable(),
  createdAt: z.iso.datetime({ offset: true }),
  /** missing_purchase: a store's claim for a purchase the member forgot to link. */
  kind: z.enum(["correction", "missing_purchase"]),
  locationName: z.string().nullable(),
  orderReference: z.string().nullable(),
  /** YYYY-MM-DD, the receipt date. */
  purchasedOn: z.string().nullable(),
  purchaseAmountMinor: z.number().int().nullable(),
});
export type AdjustmentRequestSummary = z.infer<typeof AdjustmentRequestSummary>;

// ---- Store: member lookup, loyalty activity, missing points -----------------

/** What store staff see about a member: no contact details. */
export const StoreMember = z.object({
  organizationCustomerId: z.uuid(),
  membershipNumber: z.string(),
  /** First name and last initial, e.g. "Sam R." */
  displayName: z.string(),
  status: z.enum(["active", "suspended", "closed"]),
  memberSince: z.iso.datetime({ offset: true }),
  availablePoints: z.number().int(),
  pendingPoints: z.number().int(),
  lastVisitAt: z.iso.datetime({ offset: true }).nullable(),
});
export type StoreMember = z.infer<typeof StoreMember>;

export const StoreActivityKind = z.enum(["purchase", "reward_applied", "deal_applied", "points_request"]);
export const StoreActivityItem = z.object({
  id: z.string(),
  kind: StoreActivityKind,
  occurredAt: z.iso.datetime({ offset: true }),
  membershipNumber: z.string(),
  memberName: z.string(),
  /** Points earned, spent (negative) or asked for. null while a purchase waits for the register. */
  points: z.number().int().nullable(),
  amountMinor: z.number().int().nullable(),
  orderReference: z.string().nullable(),
  description: z.string(),
  /**
   * purchase: waiting | earned | needs_review | not_counted.
   * points_request: pending | applied | rejected. Otherwise null.
   */
  status: z.string().nullable(),
});
export type StoreActivityItem = z.infer<typeof StoreActivityItem>;

export const StoreMemberDetail = z.object({ member: StoreMember, activity: z.array(StoreActivityItem) });
export type StoreMemberDetail = z.infer<typeof StoreMemberDetail>;

export const MissingPointsRequest = z.object({
  membershipNumber: z.string().trim().min(4).max(32),
  orderReference: z.string().trim().min(1).max(40),
  purchasedOn: z.iso.date(),
  /** Food and drink on the receipt, before tax and tip, in minor units. */
  purchaseAmountMinor: z.number().int().positive().max(100_000_00),
  note: z.string().trim().max(300).optional(),
});
export type MissingPointsRequest = z.infer<typeof MissingPointsRequest>;

// ---- Corporate administration: program settings, reward menu, deals ---------

const Iso = z.iso.datetime({ offset: true });
export const CatalogStatus = z.enum(["draft", "active", "paused", "retired"]);
export const LimitPeriod = z.enum(["day", "week", "month", "year", "lifetime"]);

/**
 * The settings an organization edits for its program. Saving publishes a new
 * immutable program version effective immediately; tiers and bonus rules of
 * the previous version carry over unchanged.
 */
export const ProgramSettings = z.object({
  name: z.string().trim().min(1).max(80),
  /** Points per one major currency unit of eligible spend (e.g. 100 per $1). */
  pointsPerUnit: z.number().positive().max(100_000),
  rounding: z.enum(["floor", "round", "ceil"]),
  eligibleAmountInclude: z.array(EligibleAmountComponent).min(1),
  /** Seconds after purchase before points become available (refund window). */
  pendingPeriodSeconds: z.number().int().nonnegative().max(30 * 86_400),
  /** The whole balance expires after this many months without a purchase; null = never. */
  inactivityExpiryMonths: z.number().int().positive().max(120).nullable(),
  /** Each earn expires this many months after it was earned; null = never. */
  pointsExpireAfterMonths: z.number().int().positive().max(120).nullable(),
});
export type ProgramSettings = z.infer<typeof ProgramSettings>;

export const UpdateProgramSettingsRequest = ProgramSettings.extend({
  /** Required when the program is created; must match the program's currency afterwards. */
  currency: z.string().regex(/^[A-Z]{3}$/),
});
export type UpdateProgramSettingsRequest = z.infer<typeof UpdateProgramSettingsRequest>;

export const LoyaltyProgramAdmin = z.object({
  id: z.uuid(),
  status: z.enum(["draft", "active", "retired"]),
  currency: z.string(),
  version: z.number().int().positive(),
  publishedAt: Iso.nullable(),
  settings: ProgramSettings,
  /** Bonus and conditional earning rules carried in the current version. */
  otherRuleCount: z.number().int().nonnegative(),
  tierCount: z.number().int().nonnegative(),
});
export type LoyaltyProgramAdmin = z.infer<typeof LoyaltyProgramAdmin>;

const nullableText = (max: number) => z.string().trim().max(max).nullable();

export const RewardAdmin = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string().nullable(),
  category: RewardCategory,
  pointsCost: z.number().int().nonnegative(),
  status: CatalogStatus,
  imageRef: z.string().nullable(),
  posDiscountRef: z.string().nullable(),
  availableFrom: Iso.nullable(),
  availableUntil: Iso.nullable(),
  /** null = every participating location */
  locationIds: z.array(z.uuid()).nullable(),
  perCustomerLimit: z.number().int().positive().nullable(),
  perCustomerLimitPeriod: LimitPeriod.nullable(),
  /** How long the reward stays on the member's order before the points come back. */
  holdTtlSeconds: z.number().int(),
  updatedAt: Iso,
});
export type RewardAdmin = z.infer<typeof RewardAdmin>;

/** Reward fields as sent by the console. PATCH sends any subset; POST fills the rest with defaults. */
const RewardFields = z.object({
  name: z.string().trim().min(1).max(80),
  description: nullableText(500),
  category: RewardCategory,
  pointsCost: z.number().int().nonnegative().max(10_000_000),
  status: CatalogStatus,
  imageRef: nullableText(500),
  posDiscountRef: nullableText(120),
  availableFrom: Iso.nullable(),
  availableUntil: Iso.nullable(),
  locationIds: z.array(z.uuid()).nullable(),
  perCustomerLimit: z.number().int().positive().nullable(),
  perCustomerLimitPeriod: LimitPeriod.nullable(),
  holdTtlSeconds: z.number().int().min(60).max(86_400),
});
export const RewardInput = RewardFields.extend({
  description: RewardFields.shape.description.default(null),
  status: RewardFields.shape.status.default("draft"),
  imageRef: RewardFields.shape.imageRef.default(null),
  posDiscountRef: RewardFields.shape.posDiscountRef.default(null),
  availableFrom: RewardFields.shape.availableFrom.default(null),
  availableUntil: RewardFields.shape.availableUntil.default(null),
  locationIds: RewardFields.shape.locationIds.default(null),
  perCustomerLimit: RewardFields.shape.perCustomerLimit.default(null),
  perCustomerLimitPeriod: RewardFields.shape.perCustomerLimitPeriod.default(null),
  holdTtlSeconds: RewardFields.shape.holdTtlSeconds.default(1800),
});
export type RewardInput = z.input<typeof RewardInput>;
export const RewardPatch = RewardFields.partial();
export type RewardPatch = z.infer<typeof RewardPatch>;

export const DealAudience = z.enum(["all_members", "new_members"]);

export const DealAdmin = z.object({
  id: z.uuid(),
  name: z.string(),
  description: z.string().nullable(),
  imageRef: z.string().nullable(),
  dealType: DealType,
  amountMinor: z.number().int().nullable(),
  percentOff: z.number().nullable(),
  currency: z.string().nullable(),
  minPurchaseMinor: z.number().int(),
  /** new_members: granted once at sign-up (the sign-up gift). */
  audience: DealAudience,
  validDaysAfterJoin: z.number().int().nullable(),
  perCustomerLimit: z.number().int().nullable(),
  perCustomerLimitPeriod: LimitPeriod.nullable(),
  startsAt: Iso.nullable(),
  endsAt: Iso.nullable(),
  locationIds: z.array(z.uuid()).nullable(),
  holdTtlSeconds: z.number().int(),
  posDiscountRef: z.string().nullable(),
  status: CatalogStatus,
  updatedAt: Iso,
});
export type DealAdmin = z.infer<typeof DealAdmin>;

const DealFields = z.object({
  name: z.string().trim().min(1).max(80),
  description: nullableText(500),
  imageRef: nullableText(500),
  dealType: DealType,
  amountMinor: z.number().int().nonnegative().nullable(),
  percentOff: z.number().positive().max(100).nullable(),
  currency: z.string().regex(/^[A-Z]{3}$/).nullable(),
  minPurchaseMinor: z.number().int().nonnegative(),
  audience: DealAudience,
  validDaysAfterJoin: z.number().int().positive().max(365).nullable(),
  perCustomerLimit: z.number().int().positive().nullable(),
  perCustomerLimitPeriod: LimitPeriod.nullable(),
  startsAt: Iso.nullable(),
  endsAt: Iso.nullable(),
  locationIds: z.array(z.uuid()).nullable(),
  holdTtlSeconds: z.number().int().min(60).max(86_400),
  posDiscountRef: nullableText(120),
  status: CatalogStatus,
});
const f = DealFields.shape;
const DealDefaults = DealFields.extend({
  description: f.description.default(null), imageRef: f.imageRef.default(null), amountMinor: f.amountMinor.default(null),
  percentOff: f.percentOff.default(null), currency: f.currency.default(null), minPurchaseMinor: f.minPurchaseMinor.default(0),
  audience: f.audience.default("all_members"), validDaysAfterJoin: f.validDaysAfterJoin.default(null), perCustomerLimit: f.perCustomerLimit.default(null),
  perCustomerLimitPeriod: f.perCustomerLimitPeriod.default(null), startsAt: f.startsAt.default(null), endsAt: f.endsAt.default(null),
  locationIds: f.locationIds.default(null), holdTtlSeconds: f.holdTtlSeconds.default(1800), posDiscountRef: f.posDiscountRef.default(null),
  status: f.status.default("draft"),
});
export type DealFields = z.infer<typeof DealFields>;

/** Cross-field rules shared by create and (after merging with the stored deal) update. */
export function dealProblems(d: DealFields): string[] {
  const p: string[] = [];
  if ((d.dealType === "fixed_price" || d.dealType === "amount_off") && (d.amountMinor === null || d.currency === null)) p.push("amountMinor and currency are required for this deal type");
  if (d.dealType === "percent_off" && d.percentOff === null) p.push("percentOff is required for a percent-off deal");
  if (d.audience === "new_members" && d.validDaysAfterJoin === null) p.push("validDaysAfterJoin is required for a sign-up gift");
  if (d.startsAt && d.endsAt && Date.parse(d.endsAt) <= Date.parse(d.startsAt)) p.push("endsAt must be after startsAt");
  return p;
}

export const DealInput = DealDefaults.superRefine((d, ctx) => {
  for (const message of dealProblems(d)) ctx.addIssue({ code: "custom", message });
});
export type DealInput = z.input<typeof DealInput>;
export const DealPatch = DealFields.partial();
export type DealPatch = z.infer<typeof DealPatch>;
