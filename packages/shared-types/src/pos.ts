import { z } from "zod";
import { CurrencyCode, Timestamp, Uuid } from "./common.js";

export const PosProviderCode = z.enum(["clover", "toast", "square", "fixture", "demo"]);
export type PosProviderCode = z.infer<typeof PosProviderCode>;

export const PosTransactionStatus = z.enum(["open", "paid", "partially_refunded", "refunded", "voided"]);
export type PosTransactionStatus = z.infer<typeof PosTransactionStatus>;

export const NormalizedLineItem = z.object({
  externalLineId: z.string(),
  externalProductRef: z.string().nullable(),
  name: z.string(),
  category: z.string().nullable(),
  quantity: z.number().positive(),
  unitPriceMinor: z.number().int(),
  discountMinor: z.number().int().default(0),
  totalMinor: z.number().int(),
  refunded: z.boolean().default(false),
});
export type NormalizedLineItem = z.infer<typeof NormalizedLineItem>;

/**
 * Provider-independent transaction. Every adapter maps provider data into this
 * shape; the loyalty engine only ever sees this type. Amounts are minor units.
 */
export const NormalizedTransaction = z.object({
  organizationId: Uuid,
  locationId: Uuid,
  posConnectionId: Uuid,
  provider: PosProviderCode,
  externalTransactionId: z.string(),
  externalOrderId: z.string().nullable(),
  providerEventId: z.string().nullable(),
  externalCustomerRef: z.string().nullable(),
  currency: CurrencyCode,
  subtotalMinor: z.number().int(),
  discountMinor: z.number().int(),
  taxMinor: z.number().int(),
  tipMinor: z.number().int(),
  serviceChargeMinor: z.number().int(),
  feeMinor: z.number().int(),
  totalMinor: z.number().int(),
  refundedMinor: z.number().int().nonnegative(),
  status: PosTransactionStatus,
  purchasedAt: Timestamp,
  providerUpdatedAt: Timestamp.nullable(),
  lineItems: z.array(NormalizedLineItem),
});
export type NormalizedTransaction = z.infer<typeof NormalizedTransaction>;

/** What a provider can do. Unverified capabilities must be false. */
export const PosCapabilities = z.object({
  oauth: z.boolean(),
  webhooks: z.boolean(),
  webhookSignatureVerification: z.boolean(),
  /** Can TOGIVA attach a customer to an in-progress order through the provider API? */
  customerAttachToOpenOrder: z.boolean(),
  orderReferenceLookup: z.boolean(),
  recentTransactionsList: z.boolean(),
  refunds: z.boolean(),
  historicalSync: z.boolean(),
  /** Has each capability been verified against provider docs/sandbox? */
  verified: z.boolean(),
});
export type PosCapabilities = z.infer<typeof PosCapabilities>;

export interface PosWebhookVerificationInput {
  headers: Record<string, string | undefined>;
  rawBody: Buffer;
}

export interface PosInboundEvent {
  providerEventId: string;
  externalMerchantId: string;
  eventType: "transaction.upsert" | "transaction.refund" | "transaction.void" | "other";
  externalTransactionId: string | null;
  occurredAt: string;
  raw: unknown;
}

export interface PosAdapterContext {
  organizationId: string;
  posConnectionId: string;
  /** Decrypted credentials, only ever available inside the worker process. */
  credentials: Record<string, string>;
}

/**
 * Contract every POS provider implements (packages/pos-* in later phases).
 * The loyalty engine and connection workflow depend on this interface only.
 */
export interface PosAdapter {
  readonly provider: PosProviderCode;
  readonly capabilities: PosCapabilities;
  verifyWebhook(input: PosWebhookVerificationInput, webhookSecret: string): boolean;
  parseWebhook(rawBody: Buffer): PosInboundEvent[];
  fetchTransaction(ctx: PosAdapterContext, externalTransactionId: string, locationMap: Map<string, string>): Promise<NormalizedTransaction | null>;
  listTransactions(ctx: PosAdapterContext, window: { from: Date; to: Date; cursor?: string }, locationMap: Map<string, string>): Promise<{ items: NormalizedTransaction[]; nextCursor: string | null }>;
  /** Only when capabilities.customerAttachToOpenOrder is true. */
  attachCustomerToOrder?(ctx: PosAdapterContext, externalOrderId: string, externalCustomerRef: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Demo register: a stand-in POS for organizations whose real POS is not
// connected yet. Sales land in pos_transactions (provider "demo") and flow
// through the same association, earning and refund pipeline as a real POS.
// ---------------------------------------------------------------------------

/** Which register a store's cashier links orders against. */
export const LocationRegister = z.object({
  /** Provider code to send when linking an order, or null when the store has no register connected. */
  provider: z.string().nullable(),
  /** True while the organization runs on the demo register. */
  demo: z.boolean(),
});
export type LocationRegister = z.infer<typeof LocationRegister>;

export const DemoRegisterSetting = z.object({
  enabled: z.boolean(),
  /** When it was last switched on, if ever. */
  enabledAt: Timestamp.nullable(),
});
export type DemoRegisterSetting = z.infer<typeof DemoRegisterSetting>;

export const DemoSaleItemInput = z.object({
  name: z.string().trim().min(1).max(80),
  category: z.string().trim().min(1).max(40).optional(),
  /** The brand's own product reference, so earning rules that target products still work. */
  productRef: z.string().trim().min(1).max(80).optional(),
  quantity: z.number().int().min(1).max(20),
  unitPriceMinor: z.number().int().min(0).max(100_000),
});
export type DemoSaleItemInput = z.infer<typeof DemoSaleItemInput>;

export const CreateDemoSaleRequest = z.object({
  items: z.array(DemoSaleItemInput).min(1).max(30),
  /** Discounts taken at the register (a reward or deal applied), as a positive amount. */
  discountMinor: z.number().int().min(0).max(1_000_000).default(0),
  taxMinor: z.number().int().min(0).max(1_000_000).default(0),
  idempotencyKey: z.string().min(8).max(128),
});
export type CreateDemoSaleRequest = z.infer<typeof CreateDemoSaleRequest>;

export const DemoSale = z.object({
  id: Uuid,
  /** What the cashier types into "POS order number" to link a member. */
  orderNumber: z.string(),
  items: z.array(z.object({ name: z.string(), quantity: z.number(), unitPriceMinor: z.number().int(), totalMinor: z.number().int() })),
  currency: CurrencyCode,
  subtotalMinor: z.number().int(),
  discountMinor: z.number().int(),
  taxMinor: z.number().int(),
  totalMinor: z.number().int(),
  refundedMinor: z.number().int(),
  status: PosTransactionStatus,
  purchasedAt: Timestamp,
  /** The member this order was linked to, if any. */
  member: z.object({ firstName: z.string().nullable(), membershipNumberLast4: z.string() }).nullable(),
  link: z.enum(["waiting", "earned", "needs_review", "not_counted"]).nullable(),
  /** Points the member kept from this sale (after any refund), once earned. */
  points: z.number().int().nullable(),
});
export type DemoSale = z.infer<typeof DemoSale>;
