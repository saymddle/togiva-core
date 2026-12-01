import { z } from "zod";
import {
  ActivityItem,
  AdjustmentDecisionInput,
  AdjustmentRequestInput,
  AdjustmentRequestSummary,
  AssociateOrderRequest,
  ConnectionCodeReservation,
  ConnectionCodeState,
  CustomerMembership,
  DealAdmin,
  DealInput,
  DealPatch,
  LoyaltyProgramAdmin,
  MissingPointsRequest,
  StoreActivityItem,
  StoreMemberDetail,
  RewardAdmin,
  RewardInput,
  ContentImage,
  ContentImageUpload,
  HomeHighlight,
  HomeHighlightAdmin,
  HomeHighlightInput,
  HomeHighlightPatch,
  MAX_CONTENT_IMAGE_BYTES,
  ReorderHighlightsRequest,
  RewardPatch,
  UpdateProgramSettingsRequest,
  IssueConnectionCodeRequest,
  IssuedConnectionCode,
  AddOrderItemRequest,
  CheckoutOrder,
  DealSummary,
  MemberOrder,
  OrderItem,
  LocationSummary,
  LookupConnectionCodeRequest,
  Me,
  OrganizationSummary,
  Page,
  PageQuery,
  CustomerRedemption,
  RedemptionStatus,
  RewardSummary,
  TransactionAssociation,
  Wallet,
  CreateDemoSaleRequest,
  DemoRegisterSetting,
  DemoSale,
  LocationRegister,
  CreateStaffInvitationRequest,
  CreateStoreInvitationRequest,
  MyStaffInvitation,
  MyStaffInvitations,
  StaffDirectory,
  StaffInvitation,
} from "@togiva/shared-types";
import { defineRoute } from "./route.js";

const OrgParams = z.object({ organizationId: z.uuid() });
const SlugParams = z.object({ slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/) });
const LocationParams = OrgParams.extend({ locationId: z.uuid() });
const ReservationParams = LocationParams.extend({ reservationId: z.uuid() });
const OrderItemParams = OrgParams.extend({ itemId: z.uuid() });
const AdjustmentParams = OrgParams.extend({ adjustmentId: z.uuid() });
const RewardParams = OrgParams.extend({ rewardId: z.uuid() });
const DealParams = OrgParams.extend({ dealId: z.uuid() });
const HighlightParams = OrgParams.extend({ highlightId: z.uuid() });
const ContentImageParams = OrgParams.extend({ imageId: z.uuid() });
const DemoSaleParams = LocationParams.extend({ saleId: z.uuid() });
const InvitationParams = OrgParams.extend({ invitationId: z.uuid() });
const StoreInvitationParams = LocationParams.extend({ invitationId: z.uuid() });
const StaffUserParams = OrgParams.extend({ userId: z.uuid() });
const StoreStaffUserParams = LocationParams.extend({ userId: z.uuid() });
const MemberNumberParams = LocationParams.extend({ membershipNumber: z.string().regex(/^[0-9A-Za-z-]{4,32}$/) });
const AdjustmentStatus = z.enum(["pending", "approved", "rejected", "applied"]);

export const EnrollmentRequest = z.object({
  firstName: z.string().trim().min(1).max(80),
  lastName: z.string().trim().max(80).optional(),
  preferredLocationId: z.uuid().optional(),
  birthMonth: z.number().int().min(1).max(12).optional(),
  birthDay: z.number().int().min(1).max(31).optional(),
  consents: z.array(z.object({ type: z.string().regex(/^[a-z_]+$/), granted: z.boolean(), policyVersion: z.string().min(1) })).default([]),
});
export type EnrollmentRequest = z.infer<typeof EnrollmentRequest>;

export const HealthResponse = z.object({ status: z.literal("ok"), version: z.string(), database: z.enum(["ok", "unavailable"]) });

export const v1 = {
  health: defineRoute({
    id: "health", method: "GET", path: "/v1/health", summary: "Liveness and database reachability",
    auth: "public", response: HealthResponse, successStatus: 200, errors: [], status: "implemented", owner: "platform",
  }),
  getMe: defineRoute({
    id: "getMe", method: "GET", path: "/v1/me", summary: "Current identity, staff roles, effective permissions and customer memberships",
    description: "Creates the user_profiles row on first call from verified token claims. Client apps use this to build role-based navigation; the server still authorizes every call.",
    auth: "user", response: Me, successStatus: 200, errors: ["unauthenticated", "conflict"], status: "implemented", owner: "identity-access",
  }),
  enroll: defineRoute({
    id: "enroll", method: "POST", path: "/v1/me/organizations/{organizationId}/enrollment", summary: "Join an organization's membership program",
    description: "Creates the global customer profile if needed and an organization-specific membership. Idempotent: calling again returns the existing membership.",
    auth: "user", params: OrgParams, body: EnrollmentRequest, response: CustomerMembership, successStatus: 201,
    errors: ["unauthenticated", "not_found", "validation_failed"], status: "implemented", owner: "customer-identity",
  }),
  getOrganizationBySlug: defineRoute({
    id: "getOrganizationBySlug", method: "GET", path: "/v1/organizations/by-slug/{slug}",
    summary: "Resolve a client application's configured organization slug to its public summary (active organizations only)",
    auth: "public", params: SlugParams, response: OrganizationSummary, successStatus: 200,
    errors: ["not_found"], status: "implemented", owner: "organizations",
  }),
  listLocations: defineRoute({
    id: "listLocations", method: "GET", path: "/v1/organizations/{organizationId}/locations", summary: "Locations visible to the caller",
    description: "Staff see locations where they hold location.read. Customers and members see active, loyalty-participating locations.",
    auth: "user", params: OrgParams, query: PageQuery, response: Page(LocationSummary), successStatus: 200,
    errors: ["unauthenticated"], status: "implemented", owner: "organizations",
  }),
  getLocation: defineRoute({
    id: "getLocation", method: "GET", path: "/v1/organizations/{organizationId}/locations/{locationId}", summary: "One location",
    auth: "user", params: LocationParams, response: LocationSummary, successStatus: 200,
    errors: ["unauthenticated", "not_found"], status: "implemented", owner: "organizations",
  }),

  // ---- Connection codes: customer --------------------------------------------
  issueConnectionCode: defineRoute({
    id: "issueConnectionCode", method: "POST", path: "/v1/me/organizations/{organizationId}/connection-codes",
    summary: "Generate a four-digit connection code for a location",
    description: "Revokes the customer's previous active code (a code already reserved by a cashier is left to finish). The raw code is returned only in this response.",
    auth: "customer", params: OrgParams, body: IssueConnectionCodeRequest, response: IssuedConnectionCode, successStatus: 201,
    errors: ["unauthenticated", "membership_required", "location_not_participating", "rate_limited", "connection_code_space_exhausted"],
    status: "implemented", owner: "connection-codes",
  }),
  getCurrentConnectionCode: defineRoute({
    id: "getCurrentConnectionCode", method: "GET", path: "/v1/me/organizations/{organizationId}/connection-codes/current",
    summary: "State of the customer's most recent code (for countdown and pending purchase display)",
    auth: "customer", params: OrgParams, response: ConnectionCodeState, successStatus: 200,
    errors: ["unauthenticated", "membership_required", "not_found"], status: "implemented", owner: "connection-codes",
  }),
  cancelConnectionCode: defineRoute({
    id: "cancelConnectionCode", method: "DELETE", path: "/v1/me/organizations/{organizationId}/connection-codes/current",
    summary: "Revoke the customer's active code", auth: "customer", params: OrgParams, successStatus: 204,
    errors: ["unauthenticated", "membership_required"], status: "implemented", owner: "connection-codes",
  }),

  // ---- Connection codes: cashier ---------------------------------------------
  lookupConnectionCode: defineRoute({
    id: "lookupConnectionCode", method: "POST", path: "/v1/organizations/{organizationId}/locations/{locationId}/connection-codes/lookup",
    summary: "Identify a customer by code and reserve the code for this checkout",
    description: "Atomic: of concurrent lookups for the same code exactly one succeeds. Returns minimal identification only. Failed attempts count toward per-employee and per-location lockouts.",
    auth: "staff", permission: "customer.identify", params: LocationParams, body: LookupConnectionCodeRequest, response: ConnectionCodeReservation, successStatus: 200,
    errors: ["unauthenticated", "forbidden", "connection_code_invalid", "connection_code_expired", "connection_code_already_used", "connection_code_locked_out", "validation_failed"],
    status: "implemented", owner: "connection-codes",
  }),
  releaseConnectionReservation: defineRoute({
    id: "releaseConnectionReservation", method: "POST", path: "/v1/organizations/{organizationId}/locations/{locationId}/connection-reservations/{reservationId}/release",
    summary: "Cancel a reservation (wrong customer, abandoned checkout); the code becomes usable again until it expires",
    auth: "staff", permission: "customer.identify", params: ReservationParams, successStatus: 204,
    errors: ["unauthenticated", "forbidden", "not_found", "connection_code_not_reserved_by_you"], status: "implemented", owner: "connection-codes",
  }),
  associateOrder: defineRoute({
    id: "associateOrder", method: "POST", path: "/v1/organizations/{organizationId}/locations/{locationId}/connection-reservations/{reservationId}/associate",
    summary: "Attach the identified customer to a POS order and consume the code",
    description: "Creates an association in pending_pos_confirmation. No points are awarded here: the loyalty engine awards points only after the POS confirms the sale.",
    auth: "staff", permission: "connection.associate", params: ReservationParams, body: AssociateOrderRequest, response: TransactionAssociation, successStatus: 201,
    errors: ["unauthenticated", "forbidden", "not_found", "connection_code_reservation_expired", "connection_code_not_reserved_by_you", "order_already_associated", "idempotency_conflict"],
    status: "implemented", owner: "connection-codes",
  }),

  // ---- Loyalty: customer -----------------------------------------------------
  getWallet: defineRoute({
    id: "getWallet", method: "GET", path: "/v1/me/organizations/{organizationId}/wallet", summary: "Points, tier progress and next reward",
    description: "Balances are computed from the append-only ledger. pendingPoints are earned but inside the program's refund window. dataStatus is pending_updates while a submitted purchase awaits POS confirmation or the loyalty engine.",
    auth: "customer", params: OrgParams, response: Wallet, successStatus: 200, errors: ["unauthenticated", "membership_required", "loyalty_program_unavailable"], status: "implemented", owner: "loyalty",
  }),
  listActivity: defineRoute({
    id: "listActivity", method: "GET", path: "/v1/me/organizations/{organizationId}/activity", summary: "Purchases, points and redemptions, newest first",
    auth: "customer", params: OrgParams, query: PageQuery, response: Page(ActivityItem), successStatus: 200,
    errors: ["unauthenticated", "membership_required", "loyalty_program_unavailable"], status: "implemented", owner: "loyalty",
  }),
  listRewards: defineRoute({
    id: "listRewards", method: "GET", path: "/v1/me/organizations/{organizationId}/rewards", summary: "Reward catalog with per-customer eligibility",
    description: "Active, non-surprise rewards ordered by points cost. Pass locationId to evaluate store-specific availability and stock.",
    auth: "customer", params: OrgParams, query: PageQuery.extend({ locationId: z.uuid().optional() }), response: Page(RewardSummary), successStatus: 200,
    errors: ["unauthenticated", "membership_required", "loyalty_program_unavailable"], status: "implemented", owner: "loyalty",
  }),
  listDeals: defineRoute({
    id: "listDeals", method: "GET", path: "/v1/me/organizations/{organizationId}/deals", summary: "Deals the member can use, with per-member eligibility",
    description: "Running deals for all members plus the member's own unexpired sign-up gifts. Deals cost no points. Pass locationId to evaluate store availability.",
    auth: "customer", params: OrgParams, query: z.object({ locationId: z.uuid().optional() }), response: z.object({ items: z.array(DealSummary) }), successStatus: 200,
    errors: ["unauthenticated", "membership_required"], status: "implemented", owner: "loyalty",
  }),
  getMyOrder: defineRoute({
    id: "getMyOrder", method: "GET", path: "/v1/me/organizations/{organizationId}/order", summary: "The reward and deal held on the member's order",
    description: "Shown under the four-digit code. Holds that expired or were applied are not included.",
    auth: "customer", params: OrgParams, response: MemberOrder, successStatus: 200,
    errors: ["unauthenticated", "membership_required"], status: "implemented", owner: "loyalty",
  }),
  addOrderItem: defineRoute({
    id: "addOrderItem", method: "POST", path: "/v1/me/organizations/{organizationId}/order/items", summary: "Add a reward or deal to the order (one of each)",
    description: "A reward's points are taken at once and returned if the hold expires or is removed. A cashier applies held items after identifying the member with the four-digit code. Idempotent per idempotencyKey: a retry returns the same item with 200.",
    auth: "customer", params: OrgParams, body: AddOrderItemRequest, response: OrderItem, successStatus: 201,
    errors: ["unauthenticated", "membership_required", "loyalty_program_unavailable", "not_found", "location_not_participating", "insufficient_points", "reward_unavailable", "deal_unavailable", "order_slot_taken", "conflict", "idempotency_conflict"],
    status: "implemented", owner: "loyalty",
  }),
  removeOrderItem: defineRoute({
    id: "removeOrderItem", method: "DELETE", path: "/v1/me/organizations/{organizationId}/order/items/{itemId}", summary: "Remove a held reward or deal; a reward's points come back",
    auth: "customer", params: OrderItemParams, successStatus: 204,
    errors: ["unauthenticated", "membership_required", "not_found", "order_item_unavailable"], status: "implemented", owner: "loyalty",
  }),
  listMyRedemptions: defineRoute({
    id: "listMyRedemptions", method: "GET", path: "/v1/me/organizations/{organizationId}/redemptions", summary: "The caller's reward redemptions, newest first",
    auth: "customer", params: OrgParams, query: PageQuery.extend({ status: RedemptionStatus.optional() }), response: Page(CustomerRedemption), successStatus: 200,
    errors: ["unauthenticated", "membership_required", "loyalty_program_unavailable"], status: "implemented", owner: "loyalty",
  }),

  // ---- Loyalty: store staff ---------------------------------------------------
  getCheckoutOrder: defineRoute({
    id: "getCheckoutOrder", method: "GET", path: "/v1/organizations/{organizationId}/locations/{locationId}/connection-reservations/{reservationId}/order",
    summary: "Rewards and deals the identified member has held for this store",
    description: "Call after lookupConnectionCode. Only the cashier holding the reservation can read it, while the reservation is live or up to 30 minutes after the order was linked.",
    auth: "staff", permission: "rewards.redeem.verify", params: ReservationParams, response: CheckoutOrder, successStatus: 200,
    errors: ["unauthenticated", "forbidden", "not_found", "connection_code_not_reserved_by_you", "connection_code_reservation_expired"],
    status: "implemented", owner: "loyalty",
  }),
  applyOrderItem: defineRoute({
    id: "applyOrderItem", method: "POST", path: "/v1/organizations/{organizationId}/locations/{locationId}/connection-reservations/{reservationId}/order/items/{itemId}/apply",
    summary: "Mark a held reward or deal as applied to this checkout (exactly once)",
    description: "The cashier rings the reward or deal into the POS, then calls this. Concurrent calls serialize: one succeeds, the rest get order_item_unavailable.",
    auth: "staff", permission: "rewards.redeem.verify", params: ReservationParams.extend({ itemId: z.uuid() }), response: OrderItem, successStatus: 200,
    errors: ["unauthenticated", "forbidden", "not_found", "connection_code_not_reserved_by_you", "connection_code_reservation_expired", "order_item_unavailable"],
    status: "implemented", owner: "loyalty",
  }),
  requestLocationAdjustment: defineRoute({
    id: "requestLocationAdjustment", method: "POST", path: "/v1/organizations/{organizationId}/locations/{locationId}/loyalty/adjustments",
    summary: "Request a points correction for a member (store-level)", description: "Creates a pending request. Balances change only after a different person approves it.",
    auth: "staff", permission: "loyalty.adjust.request", params: LocationParams, body: AdjustmentRequestInput.omit({ locationId: true }),
    response: AdjustmentRequestSummary, successStatus: 201, errors: ["unauthenticated", "forbidden", "not_found", "validation_failed", "loyalty_program_unavailable"],
    status: "implemented", owner: "loyalty",
  }),

  getStoreMember: defineRoute({
    id: "getStoreMember", method: "GET", path: "/v1/organizations/{organizationId}/locations/{locationId}/loyalty/members/{membershipNumber}",
    summary: "Find a member by membership number: balance and what they did at this store",
    description: "Shows first name and last initial only, never contact details. Each lookup is audited.",
    auth: "staff", permission: "customer.read_membership", params: MemberNumberParams, response: StoreMemberDetail, successStatus: 200,
    errors: ["unauthenticated", "forbidden", "not_found"], status: "implemented", owner: "loyalty",
  }),
  listStoreActivity: defineRoute({
    id: "listStoreActivity", method: "GET", path: "/v1/organizations/{organizationId}/locations/{locationId}/loyalty/activity",
    summary: "Loyalty activity at this store, newest first",
    description: "Member orders linked at the counter (and the points they earned), rewards and deals applied, and points requests with their status.",
    auth: "staff", permission: "loyalty.read", params: LocationParams, query: PageQuery, response: Page(StoreActivityItem), successStatus: 200,
    errors: ["unauthenticated", "forbidden"], status: "implemented", owner: "loyalty",
  }),
  requestMissingPoints: defineRoute({
    id: "requestMissingPoints", method: "POST", path: "/v1/organizations/{organizationId}/locations/{locationId}/loyalty/missing-points",
    summary: "Ask for points a member missed on a purchase at this store",
    description: "Points are worked out from the receipt amount with the base earning rate in effect that day. Creates a pending request for corporate to approve. One claim per order; an order already linked at the counter can't be claimed. Receipts up to 30 days old.",
    auth: "staff", permission: "loyalty.adjust.request", params: LocationParams, body: MissingPointsRequest, response: AdjustmentRequestSummary, successStatus: 201,
    errors: ["unauthenticated", "forbidden", "not_found", "validation_failed", "conflict", "order_already_associated", "loyalty_program_unavailable"],
    status: "implemented", owner: "loyalty",
  }),

  // ---- Loyalty: organization --------------------------------------------------
  requestAdjustment: defineRoute({
    id: "requestAdjustment", method: "POST", path: "/v1/organizations/{organizationId}/loyalty/adjustments",
    summary: "Request a points correction for a member (organization-level)", description: "Creates a pending request. Balances change only after a different person approves it.",
    auth: "staff", permission: "loyalty.adjust.request", params: OrgParams, body: AdjustmentRequestInput,
    response: AdjustmentRequestSummary, successStatus: 201, errors: ["unauthenticated", "forbidden", "not_found", "validation_failed", "loyalty_program_unavailable"],
    status: "implemented", owner: "loyalty",
  }),
  listAdjustments: defineRoute({
    id: "listAdjustments", method: "GET", path: "/v1/organizations/{organizationId}/loyalty/adjustments", summary: "Adjustment requests, newest first",
    auth: "staff", permission: "loyalty.adjust.approve", params: OrgParams, query: PageQuery.extend({ status: AdjustmentStatus.optional() }),
    response: Page(AdjustmentRequestSummary), successStatus: 200, errors: ["unauthenticated", "forbidden"], status: "implemented", owner: "loyalty",
  }),
  decideAdjustment: defineRoute({
    id: "decideAdjustment", method: "POST", path: "/v1/organizations/{organizationId}/loyalty/adjustments/{adjustmentId}/decision",
    summary: "Approve (apply to the ledger) or reject an adjustment request", description: "The reviewer must be a different person from the requester.",
    auth: "staff", permission: "loyalty.adjust.approve", params: AdjustmentParams, body: AdjustmentDecisionInput,
    response: AdjustmentRequestSummary, successStatus: 200, errors: ["unauthenticated", "forbidden", "not_found", "conflict", "insufficient_points"],
    status: "implemented", owner: "loyalty",
  }),

  // ---- Loyalty: program settings, reward menu and deals (corporate) ---------
  getProgramSettings: defineRoute({
    id: "getProgramSettings", method: "GET", path: "/v1/organizations/{organizationId}/loyalty/program", summary: "The rewards program and its current settings",
    description: "program is null until the organization saves its first settings.",
    auth: "staff", permission: "loyalty.read", params: OrgParams, response: z.object({ program: LoyaltyProgramAdmin.nullable() }), successStatus: 200,
    errors: ["unauthenticated", "forbidden"], status: "implemented", owner: "loyalty",
  }),
  updateProgramSettings: defineRoute({
    id: "updateProgramSettings", method: "PUT", path: "/v1/organizations/{organizationId}/loyalty/program", summary: "Save program settings (publishes a new version now)",
    description: "Creates the program on first save. Each save publishes a new immutable version effective immediately; purchases made earlier keep the rules that applied then. Tiers and bonus rules carry over.",
    auth: "staff", permission: "loyalty.configure", params: OrgParams, body: UpdateProgramSettingsRequest, response: LoyaltyProgramAdmin, successStatus: 200,
    errors: ["unauthenticated", "forbidden", "validation_failed"], status: "implemented", owner: "loyalty",
  }),
  listRewardCatalog: defineRoute({
    id: "listRewardCatalog", method: "GET", path: "/v1/organizations/{organizationId}/loyalty/rewards", summary: "Every reward on the menu, any status, cheapest first",
    auth: "staff", permission: "rewards.read", params: OrgParams, response: z.object({ items: z.array(RewardAdmin) }), successStatus: 200,
    errors: ["unauthenticated", "forbidden"], status: "implemented", owner: "loyalty",
  }),
  createReward: defineRoute({
    id: "createReward", method: "POST", path: "/v1/organizations/{organizationId}/loyalty/rewards", summary: "Add a reward to the menu",
    auth: "staff", permission: "rewards.manage", params: OrgParams, body: RewardInput, response: RewardAdmin, successStatus: 201,
    errors: ["unauthenticated", "forbidden", "validation_failed", "loyalty_program_unavailable"], status: "implemented", owner: "loyalty",
  }),
  updateReward: defineRoute({
    id: "updateReward", method: "PATCH", path: "/v1/organizations/{organizationId}/loyalty/rewards/{rewardId}", summary: "Change a reward (price, status, stores, ...)",
    description: "Rewards already on a member's order keep the points they were added for.",
    auth: "staff", permission: "rewards.manage", params: RewardParams, body: RewardPatch, response: RewardAdmin, successStatus: 200,
    errors: ["unauthenticated", "forbidden", "not_found", "validation_failed"], status: "implemented", owner: "loyalty",
  }),
  listDealCatalog: defineRoute({
    id: "listDealCatalog", method: "GET", path: "/v1/organizations/{organizationId}/deals", summary: "Every deal and sign-up gift, any status",
    auth: "staff", permission: "rewards.read", params: OrgParams, response: z.object({ items: z.array(DealAdmin) }), successStatus: 200,
    errors: ["unauthenticated", "forbidden"], status: "implemented", owner: "loyalty",
  }),
  createDeal: defineRoute({
    id: "createDeal", method: "POST", path: "/v1/organizations/{organizationId}/deals", summary: "Create a deal or sign-up gift",
    description: "A sign-up gift (audience new_members) is granted to members who join while it is active.",
    auth: "staff", permission: "rewards.manage", params: OrgParams, body: DealInput, response: DealAdmin, successStatus: 201,
    errors: ["unauthenticated", "forbidden", "validation_failed"], status: "implemented", owner: "loyalty",
  }),
  updateDeal: defineRoute({
    id: "updateDeal", method: "PATCH", path: "/v1/organizations/{organizationId}/deals/{dealId}", summary: "Change a deal",
    auth: "staff", permission: "rewards.manage", params: DealParams, body: DealPatch, response: DealAdmin, successStatus: 200,
    errors: ["unauthenticated", "forbidden", "not_found", "validation_failed"], status: "implemented", owner: "loyalty",
  }),

  // ---- Content: Home highlights (promo cards) -------------------------------
  listHomeHighlights: defineRoute({
    id: "listHomeHighlights", method: "GET", path: "/v1/organizations/{organizationId}/home-highlights", summary: "Promo cards to show on the member app's Home screen",
    description: "Published cards inside their start/end dates, in corporate's order (at most 8). Public, so the app can show them before sign-in.",
    auth: "public", params: OrgParams, response: z.object({ items: z.array(HomeHighlight) }), successStatus: 200,
    errors: ["not_found"], status: "implemented", owner: "content",
  }),
  listHomeHighlightCatalog: defineRoute({
    id: "listHomeHighlightCatalog", method: "GET", path: "/v1/organizations/{organizationId}/home-highlights/catalog", summary: "Every Home highlight, any status, in display order",
    auth: "staff", permission: "campaigns.read", params: OrgParams, response: z.object({ items: z.array(HomeHighlightAdmin) }), successStatus: 200,
    errors: ["unauthenticated", "forbidden"], status: "implemented", owner: "content",
  }),
  createHomeHighlight: defineRoute({
    id: "createHomeHighlight", method: "POST", path: "/v1/organizations/{organizationId}/home-highlights", summary: "Add a Home highlight (placed last)",
    auth: "staff", permission: "campaigns.manage", params: OrgParams, body: HomeHighlightInput, response: HomeHighlightAdmin, successStatus: 201,
    errors: ["unauthenticated", "forbidden", "validation_failed"], status: "implemented", owner: "content",
  }),
  updateHomeHighlight: defineRoute({
    id: "updateHomeHighlight", method: "PATCH", path: "/v1/organizations/{organizationId}/home-highlights/{highlightId}", summary: "Change a Home highlight (text, photo, button, dates, publish, archive)",
    auth: "staff", permission: "campaigns.manage", params: HighlightParams, body: HomeHighlightPatch, response: HomeHighlightAdmin, successStatus: 200,
    errors: ["unauthenticated", "forbidden", "not_found", "validation_failed"], status: "implemented", owner: "content",
  }),
  reorderHomeHighlights: defineRoute({
    id: "reorderHomeHighlights", method: "PUT", path: "/v1/organizations/{organizationId}/home-highlights/order", summary: "Set the display order",
    description: "ids lists cards first to last; cards not listed keep their relative order after them.",
    auth: "staff", permission: "campaigns.manage", params: OrgParams, body: ReorderHighlightsRequest, response: z.object({ items: z.array(HomeHighlightAdmin) }), successStatus: 200,
    errors: ["unauthenticated", "forbidden", "validation_failed"], status: "implemented", owner: "content",
  }),
  uploadContentImage: defineRoute({
    id: "uploadContentImage", method: "POST", path: "/v1/organizations/{organizationId}/content-images", summary: "Upload a photo for a Home highlight",
    description: "JPEG, PNG or WebP, base64, at most 1.5 MB. Clients should resize before upload.",
    auth: "staff", permission: "campaigns.manage", params: OrgParams, body: ContentImageUpload, response: ContentImage, successStatus: 201,
    bodyLimitBytes: Math.ceil(MAX_CONTENT_IMAGE_BYTES / 3) * 4 + 4096,
    errors: ["unauthenticated", "forbidden", "validation_failed"], status: "implemented", owner: "content",
  }),
  getContentImage: defineRoute({
    id: "getContentImage", method: "GET", path: "/v1/organizations/{organizationId}/content-images/{imageId}", summary: "A content photo (public, cached for a year)",
    auth: "public", params: ContentImageParams, successStatus: 200, binaryResponse: { contentTypes: ["image/jpeg", "image/png", "image/webp"] },
    errors: ["not_found"], status: "implemented", owner: "content",
  }),
  getLocationRegister: defineRoute({
    id: "getLocationRegister", method: "GET", path: "/v1/organizations/{organizationId}/locations/{locationId}/register",
    summary: "Which register this store links orders against",
    description: "The provider code the cashier sends when linking an order, and whether it is the demo register.",
    auth: "staff", permission: "connection.associate", params: LocationParams, response: LocationRegister, successStatus: 200,
    errors: ["unauthenticated", "forbidden"], status: "implemented", owner: "pos",
  }),
  listDemoSales: defineRoute({
    id: "listDemoSales", method: "GET", path: "/v1/organizations/{organizationId}/locations/{locationId}/demo-register/sales",
    summary: "Recent demo register sales at this store, newest first",
    auth: "staff", permission: "connection.associate", params: LocationParams, response: z.object({ items: z.array(DemoSale) }), successStatus: 200,
    errors: ["unauthenticated", "forbidden", "conflict"], status: "implemented", owner: "pos",
  }),
  createDemoSale: defineRoute({
    id: "createDemoSale", method: "POST", path: "/v1/organizations/{organizationId}/locations/{locationId}/demo-register/sales",
    summary: "Ring up a paid sale on the demo register",
    description: "Records the sale as the POS would and returns its order number. Linking a member to that order number earns points through the normal pipeline. Refused when the demo register is off.",
    auth: "staff", permission: "connection.associate", params: LocationParams, body: CreateDemoSaleRequest, response: DemoSale, successStatus: 201,
    errors: ["unauthenticated", "forbidden", "validation_failed", "conflict"], status: "implemented", owner: "pos",
  }),
  refundDemoSale: defineRoute({
    id: "refundDemoSale", method: "POST", path: "/v1/organizations/{organizationId}/locations/{locationId}/demo-register/sales/{saleId}/refund",
    summary: "Refund a demo sale in full",
    description: "Marks the sale refunded, as a POS refund would. A member who earned on it loses those points through the normal reversal.",
    auth: "staff", permission: "loyalty.adjust.request", params: DemoSaleParams, response: DemoSale, successStatus: 200,
    errors: ["unauthenticated", "forbidden", "not_found", "conflict"], status: "implemented", owner: "pos",
  }),
  getDemoRegister: defineRoute({
    id: "getDemoRegister", method: "GET", path: "/v1/organizations/{organizationId}/demo-register", summary: "Whether the demo register is on",
    auth: "staff", permission: "loyalty.read", params: OrgParams, response: DemoRegisterSetting, successStatus: 200,
    errors: ["unauthenticated", "forbidden"], status: "implemented", owner: "pos",
  }),
  setDemoRegister: defineRoute({
    id: "setDemoRegister", method: "PUT", path: "/v1/organizations/{organizationId}/demo-register", summary: "Turn the demo register on or off",
    description: "Refused while a real POS connection is active. Turning it off keeps past demo sales and points.",
    auth: "staff", permission: "loyalty.configure", params: OrgParams, body: z.object({ enabled: z.boolean() }), response: DemoRegisterSetting, successStatus: 200,
    errors: ["unauthenticated", "forbidden", "conflict"], status: "implemented", owner: "pos",
  }),

  // Staff and invitations. Corporate manages everyone from the console; a
  // store's managers manage their own store's team from the franchise portal.
  listStaff: defineRoute({
    id: "listStaff", method: "GET", path: "/v1/organizations/{organizationId}/staff",
    summary: "Everyone with staff access to the organization, and pending invitations",
    auth: "staff", permission: "staff.read", params: OrgParams, response: StaffDirectory, successStatus: 200,
    errors: ["unauthenticated", "forbidden"], status: "implemented", owner: "identity-access",
  }),
  createStaffInvitation: defineRoute({
    id: "createStaffInvitation", method: "POST", path: "/v1/organizations/{organizationId}/staff-invitations",
    summary: "Invite someone by email to a corporate role or to a store",
    description: "Corporate roles take no location; store roles need one. The person signs in (or creates an account) with that email, confirms it, and accepts. A pending invitation for the same email, role and store is replaced. Valid for 14 days.",
    auth: "staff", permission: "staff.manage", params: OrgParams, body: CreateStaffInvitationRequest, response: StaffInvitation, successStatus: 201,
    errors: ["unauthenticated", "forbidden", "validation_failed", "conflict"], status: "implemented", owner: "identity-access",
  }),
  revokeStaffInvitation: defineRoute({
    id: "revokeStaffInvitation", method: "POST", path: "/v1/organizations/{organizationId}/staff-invitations/{invitationId}/revoke",
    summary: "Cancel a pending invitation",
    auth: "staff", permission: "staff.manage", params: InvitationParams, response: StaffInvitation, successStatus: 200,
    errors: ["unauthenticated", "forbidden", "not_found", "conflict"], status: "implemented", owner: "identity-access",
  }),
  removeStaffMember: defineRoute({
    id: "removeStaffMember", method: "POST", path: "/v1/organizations/{organizationId}/staff/{userId}/remove",
    summary: "Take away all of a person's staff access to the organization",
    description: "Their account and any customer membership stay. Refused for yourself and for the last corporate administrator.",
    auth: "staff", permission: "staff.manage", params: StaffUserParams, successStatus: 204,
    errors: ["unauthenticated", "forbidden", "not_found", "conflict"], status: "implemented", owner: "identity-access",
  }),
  listStoreStaff: defineRoute({
    id: "listStoreStaff", method: "GET", path: "/v1/organizations/{organizationId}/locations/{locationId}/staff",
    summary: "A store's team and its pending invitations",
    auth: "staff", permission: "staff.read", params: LocationParams, response: StaffDirectory, successStatus: 200,
    errors: ["unauthenticated", "forbidden"], status: "implemented", owner: "identity-access",
  }),
  createStoreInvitation: defineRoute({
    id: "createStoreInvitation", method: "POST", path: "/v1/organizations/{organizationId}/locations/{locationId}/staff-invitations",
    summary: "Invite someone by email to this store's team",
    auth: "staff", permission: "staff.manage", params: LocationParams, body: CreateStoreInvitationRequest, response: StaffInvitation, successStatus: 201,
    errors: ["unauthenticated", "forbidden", "validation_failed", "conflict"], status: "implemented", owner: "identity-access",
  }),
  revokeStoreInvitation: defineRoute({
    id: "revokeStoreInvitation", method: "POST", path: "/v1/organizations/{organizationId}/locations/{locationId}/staff-invitations/{invitationId}/revoke",
    summary: "Cancel a pending invitation to this store",
    auth: "staff", permission: "staff.manage", params: StoreInvitationParams, response: StaffInvitation, successStatus: 200,
    errors: ["unauthenticated", "forbidden", "not_found", "conflict"], status: "implemented", owner: "identity-access",
  }),
  removeStoreStaffMember: defineRoute({
    id: "removeStoreStaffMember", method: "POST", path: "/v1/organizations/{organizationId}/locations/{locationId}/staff/{userId}/remove",
    summary: "Take a person off this store's team",
    description: "Removes their roles at this store only. Refused for yourself.",
    auth: "staff", permission: "staff.manage", params: StoreStaffUserParams, successStatus: 204,
    errors: ["unauthenticated", "forbidden", "not_found", "conflict"], status: "implemented", owner: "identity-access",
  }),
  listMyStaffInvitations: defineRoute({
    id: "listMyStaffInvitations", method: "GET", path: "/v1/me/staff-invitations",
    summary: "Pending staff invitations for the signed-in person's email",
    auth: "user", response: MyStaffInvitations, successStatus: 200, errors: ["unauthenticated", "conflict"], status: "implemented", owner: "identity-access",
  }),
  acceptStaffInvitation: defineRoute({
    id: "acceptStaffInvitation", method: "POST", path: "/v1/me/staff-invitations/{invitationId}/accept",
    summary: "Accept a staff invitation sent to your confirmed email",
    auth: "user", params: z.object({ invitationId: z.uuid() }), response: MyStaffInvitation, successStatus: 200,
    errors: ["unauthenticated", "forbidden", "not_found", "conflict"], status: "implemented", owner: "identity-access",
  }),
} as const;

export type V1Routes = typeof v1;
export const v1Routes = Object.values(v1);
