import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ActivityItem, CheckoutOrder, DealSummary, OrderItem, Wallet } from "@togiva/shared-types";
import { createHarness, type Harness } from "./harness.js";

// Every program value below is synthetic test configuration, not any client's program.
let h: Harness;
const s = {} as Record<"org" | "l1" | "l2" | "pos" | "program" | "version" | "tier1" | "tier2" | "cashier" | "cashier2" | "gm" | "admin1" | "admin2", string>;
const key = () => `idem-${randomUUID()}`;

async function createProgram(orgId: string, opts: { pendingPeriodSeconds?: number; inactivityExpiryMonths?: number } = {}) {
  const p = await h.admin.query<{ id: string }>("insert into togiva.loyalty_programs (organization_id, name, status, currency) values ($1, 'Test Program', 'active', 'USD') returning id", [orgId]);
  const config = {
    eligibleAmount: { include: ["subtotal", "discount"], excludeProductRefs: [], excludeCategories: [] },
    rounding: "floor", pointsExpireAfterMonths: null, qualification: { metric: "qualifying_spend", period: "calendar_year" },
    pendingPeriodSeconds: opts.pendingPeriodSeconds ?? 0, earningLocations: "all_participating",
    ...(opts.inactivityExpiryMonths ? { inactivityExpiryMonths: opts.inactivityExpiryMonths } : {}),
  };
  const v = await h.admin.query<{ id: string }>(
    "insert into togiva.loyalty_program_versions (organization_id, loyalty_program_id, version, status, config, effective_from, published_at) values ($1, $2, 1, 'published', $3, now() - interval '1 day', now()) returning id",
    [orgId, p.rows[0]!.id, JSON.stringify(config)]);
  return { programId: p.rows[0]!.id, versionId: v.rows[0]!.id };
}
async function addRule(orgId: string, versionId: string, r: { type: string; pointsPerUnit?: number; bonusPoints?: number; conditions?: object; priority?: number }) {
  await h.admin.query(
    "insert into togiva.loyalty_earning_rules (organization_id, program_version_id, rule_type, name, priority, points_per_unit, bonus_points, conditions) values ($1, $2, $3, $3, $4, $5, $6, $7)",
    [orgId, versionId, r.type, r.priority ?? 100, r.pointsPerUnit ?? null, r.bonusPoints ?? null, JSON.stringify(r.conditions ?? {})]);
}
async function addTier(orgId: string, versionId: string, rank: number, threshold: number, multiplier: number) {
  const t = await h.admin.query<{ id: string }>(
    "insert into togiva.loyalty_tiers (organization_id, program_version_id, rank, name, qualification_threshold, earning_multiplier) values ($1, $2, $3, $4, $5, $6) returning id",
    [orgId, versionId, rank, `Tier ${rank}`, threshold, multiplier]);
  return t.rows[0]!.id;
}
async function addReward(opts: { cost: number; name?: string; minTierRank?: number; ttl?: number; locations?: string[]; stock?: number }) {
  const r = await h.admin.query<{ id: string }>(
    `insert into togiva.rewards (organization_id, loyalty_program_id, name, category, points_cost, status, min_tier_rank, redemption_ttl_seconds, all_participating_locations)
     values ($1, $2, $3, 'food', $4, 'active', $5, $6, $7) returning id`,
    [s.org, s.program, opts.name ?? `Reward ${opts.cost}`, opts.cost, opts.minTierRank ?? null, opts.ttl ?? 900, !opts.locations]);
  const id = r.rows[0]!.id;
  for (const l of opts.locations ?? []) await h.admin.query("insert into togiva.reward_location_eligibility (organization_id, reward_id, location_id) values ($1, $2, $3)", [s.org, id, l]);
  if (opts.stock !== undefined) await h.admin.query("insert into togiva.reward_inventory (organization_id, reward_id, quantity_total) values ($1, $2, $3)", [s.org, id, opts.stock]);
  return id;
}

async function runJobs() {
  for (let i = 0; i < 20; i++) {
    await h.admin.query("update togiva.background_jobs set run_at = now() where status in ('pending', 'failed')");
    if ((await h.worker.runOnce()) === 0) return;
  }
}

/** A confirmed member purchase, as association reconciliation leaves it, then the loyalty job. */
async function purchase(orgId: string, ocId: string, subtotalMinor: number, loc = s.l1, pos = s.pos) {
  const orderId = `order-${randomUUID().slice(0, 8)}`;
  const t = await h.admin.query<{ id: string }>(
    `insert into togiva.pos_transactions (organization_id, location_id, pos_connection_id, provider_code, external_transaction_id, external_order_id,
       currency, subtotal_minor, tax_minor, total_minor, status, purchased_at)
     values ($1, $2, $3, 'fixture', $4, $4, 'USD', $5, 0, $5, 'paid', now()) returning id`,
    [orgId, loc, pos, orderId, subtotalMinor]);
  const a = await h.admin.query<{ id: string }>(
    `insert into togiva.customer_transaction_associations (organization_id, location_id, organization_customer_id, provider_code, method, external_order_id,
       pos_transaction_id, status, associated_by_user_id, idempotency_key, confirmed_at)
     values ($1, $2, $3, 'fixture', 'order_reference', $4, $5, 'confirmed', $6, $7, now()) returning id`,
    [orgId, loc, ocId, orderId, t.rows[0]!.id, s.cashier, key()]);
  await h.admin.query("select togiva.enqueue_job('loyalty.process_association', $1::jsonb, $2, $3)",
    [JSON.stringify({ associationId: a.rows[0]!.id, posTransactionId: t.rows[0]!.id }), orgId, `loyalty-assoc:${a.rows[0]!.id}`]);
  await runJobs();
  return { txnId: t.rows[0]!.id, associationId: a.rows[0]!.id };
}

async function member(orgId = s.org) {
  const c = await h.fixtures.customer(orgId);
  return { user: c.userId, oc: c.organizationCustomerId };
}
const wallet = async (user: string, orgId = s.org) => {
  const r = await h.call(user, "GET", `/v1/me/organizations/${orgId}/wallet`);
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return Wallet.parse(r.body);
};
const orderPath = () => `/v1/me/organizations/${s.org}/order`;
const hold = (user: string, kind: "reward" | "deal", refId: string, idempotencyKey = key(), locationId = s.l1) =>
  h.call(user, "POST", `${orderPath()}/items`, { kind, refId, locationId, idempotencyKey });

/** The member shows a fresh four-digit code at the store; the cashier looks it up. Returns the checkout (reservation) path. */
async function checkout(user: string, cashier = s.cashier, loc = s.l1) {
  const issued = await h.call(user, "POST", `/v1/me/organizations/${s.org}/connection-codes`, { locationId: loc });
  expect(issued.status, JSON.stringify(issued.body)).toBe(201);
  const look = await h.call(cashier, "POST", `/v1/organizations/${s.org}/locations/${loc}/connection-codes/lookup`, { code: issued.body.code, idempotencyKey: key() });
  expect(look.status, JSON.stringify(look.body)).toBe(200);
  return `/v1/organizations/${s.org}/locations/${loc}/connection-reservations/${look.body.reservationId}`;
}

async function addDeal(opts: { name: string; type?: string; amountMinor?: number; audience?: "all_members" | "new_members"; validDays?: number; limit?: number; locations?: string[] }) {
  const r = await h.admin.query<{ id: string }>(
    `insert into togiva.deals (organization_id, name, deal_type, amount_minor, currency, audience, valid_days_after_join, per_customer_limit, per_customer_limit_period, all_participating_locations, status)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'active') returning id`,
    [s.org, opts.name, opts.type ?? "free_item", opts.amountMinor ?? null, opts.amountMinor === undefined ? null : "USD", opts.audience ?? "all_members",
      opts.validDays ?? null, opts.limit ?? null, opts.limit ? "lifetime" : null, !opts.locations]);
  for (const l of opts.locations ?? []) await h.admin.query("insert into togiva.deal_location_eligibility (organization_id, deal_id, location_id) values ($1, $2, $3)", [s.org, r.rows[0]!.id, l]);
  return r.rows[0]!.id;
}

beforeAll(async () => {
  h = await createHarness();
  s.org = await h.fixtures.organization({ slug: "loyalty-org" });
  s.l1 = await h.fixtures.location(s.org, { name: "Store One" });
  s.l2 = await h.fixtures.location(s.org, { name: "Store Two" });
  s.pos = await h.fixtures.posConnection(s.org);
  const p = await createProgram(s.org);
  s.program = p.programId;
  s.version = p.versionId;
  await addRule(s.org, s.version, { type: "base_rate", pointsPerUnit: 1 });
  await addRule(s.org, s.version, { type: "fixed_bonus", bonusPoints: 5, conditions: { locationIds: [s.l2] } });
  s.tier1 = await addTier(s.org, s.version, 1, 0, 1);
  s.tier2 = await addTier(s.org, s.version, 2, 5000, 2);
  s.cashier = await h.fixtures.user({ firstName: "Cashier" });
  await h.fixtures.locationStaff(s.org, s.l1, s.cashier, "store_employee");
  s.cashier2 = await h.fixtures.user({ firstName: "CashierTwo" });
  await h.fixtures.locationStaff(s.org, s.l2, s.cashier2, "store_employee");
  s.gm = await h.fixtures.user({ firstName: "Manager" });
  await h.fixtures.locationStaff(s.org, s.l1, s.gm, "general_manager");
  s.admin1 = await h.fixtures.user();
  await h.fixtures.orgMember(s.org, s.admin1, "corporate_admin");
  s.admin2 = await h.fixtures.user();
  await h.fixtures.orgMember(s.org, s.admin2, "corporate_admin");
});
afterAll(async () => h?.close());

describe("earning", () => {
  it("awards nothing and says so when the organization has no active program", async () => {
    const other = await h.fixtures.organization();
    const m = await member(other);
    const r = await h.call(m.user, "GET", `/v1/me/organizations/${other}/wallet`);
    expect(r.body.error.code).toBe("loyalty_program_unavailable");
    const loc = await h.fixtures.location(other);
    const pos = await h.fixtures.posConnection(other);
    await purchase(other, m.oc, 1000, loc, pos);
    const errs = await h.admin.query("select error_code from togiva.integration_errors where organization_id = $1", [other]);
    expect(errs.rows.map((e) => e.error_code)).toContain("loyalty_program_not_configured");
  });

  it("earns from a confirmed purchase through the full connection-code flow, never at association time", async () => {
    const m = await member();
    const fresh = await wallet(m.user);
    expect(fresh).toMatchObject({ availablePoints: 0, pendingPoints: 0, dataStatus: "current" });
    expect(fresh.currentTier?.rank).toBe(1); // threshold-0 tier applies from day one
    expect(fresh.nextTier?.rank).toBe(2);

    const code = (await h.call(m.user, "POST", `/v1/me/organizations/${s.org}/connection-codes`, { locationId: s.l1 })).body.code;
    const res = await h.call(s.cashier, "POST", `/v1/organizations/${s.org}/locations/${s.l1}/connection-codes/lookup`, { code, terminalId: "t1", idempotencyKey: key() });
    expect(res.status).toBe(200);
    const assoc = await h.call(s.cashier, "POST", `/v1/organizations/${s.org}/locations/${s.l1}/connection-reservations/${res.body.reservationId}/associate`,
      { method: "order_reference", provider: "fixture", externalOrderId: "flow-order-1", idempotencyKey: key() });
    expect(assoc.status, JSON.stringify(assoc.body)).toBe(201);
    // Associated but the POS has not confirmed: no points, wallet says updates are pending.
    expect(await wallet(m.user)).toMatchObject({ availablePoints: 0, dataStatus: "pending_updates" });
    const pendingFeed = (await h.call(m.user, "GET", `/v1/me/organizations/${s.org}/activity`)).body.items as ActivityItem[];
    expect(pendingFeed[0]).toMatchObject({ kind: "purchase_pending", points: 0 });

    await h.admin.query(
      `insert into togiva.pos_transactions (organization_id, location_id, pos_connection_id, provider_code, external_transaction_id, external_order_id,
         currency, subtotal_minor, tax_minor, total_minor, status, purchased_at)
       values ($1, $2, $3, 'fixture', 'flow-txn-1', 'flow-order-1', 'USD', 1299, 104, 1403, 'paid', now())`, [s.org, s.l1, s.pos]);
    await runJobs();
    const w = await wallet(m.user);
    expect(w).toMatchObject({ availablePoints: 12, pendingPoints: 0, dataStatus: "current" });
    expect(w.currentTier?.rank).toBe(1);
    expect(w.qualification).toMatchObject({ metric: "qualifying_spend", progress: 1299, nextThreshold: 5000 });
    const feed = (await h.call(m.user, "GET", `/v1/me/organizations/${s.org}/activity`)).body.items as ActivityItem[];
    expect(feed).toHaveLength(1);
    expect(feed[0]).toMatchObject({ kind: "purchase_earned", points: 12, bonusPoints: 0, eligibleAmount: { amountMinor: 1299, currency: "USD" }, location: { id: s.l1, name: "Store One" } });
  });

  it("is idempotent when the earning job runs again", async () => {
    const m = await member();
    const { associationId, txnId } = await purchase(s.org, m.oc, 2000);
    await h.admin.query("select togiva.enqueue_job('loyalty.process_association', $1::jsonb, $2, 'replay-1')", [JSON.stringify({ associationId, posTransactionId: txnId }), s.org]);
    await runJobs();
    expect((await wallet(m.user)).availablePoints).toBe(20);
  });

  it("applies location bonuses and promotes tiers, then earns at the new tier's multiplier", async () => {
    const m = await member();
    await purchase(s.org, m.oc, 1000, s.l2);
    expect((await wallet(m.user)).availablePoints).toBe(15);
    await purchase(s.org, m.oc, 4000);
    const w = await wallet(m.user);
    expect(w.currentTier?.rank).toBe(2);
    expect(w.nextTier).toBeNull();
    await purchase(s.org, m.oc, 1000);
    expect((await wallet(m.user)).availablePoints).toBe(15 + 40 + 20);
  });

  it("holds points as pending during the program's refund window", async () => {
    const org = await h.fixtures.organization();
    const loc = await h.fixtures.location(org);
    const pos = await h.fixtures.posConnection(org);
    const p = await createProgram(org, { pendingPeriodSeconds: 3600 });
    await addRule(org, p.versionId, { type: "base_rate", pointsPerUnit: 1 });
    const m = await member(org);
    await purchase(org, m.oc, 800, loc, pos);
    expect(await wallet(m.user, org)).toMatchObject({ availablePoints: 0, pendingPoints: 8 });
    const feed = (await h.call(m.user, "GET", `/v1/me/organizations/${org}/activity`)).body.items as ActivityItem[];
    expect(feed[0]).toMatchObject({ kind: "purchase_pending", points: 8 });
  });
});

describe("refunds and voids", () => {
  it("appends compensating entries and never edits the original", async () => {
    const m = await member();
    const { txnId } = await purchase(s.org, m.oc, 3000);
    expect((await wallet(m.user)).availablePoints).toBe(30);
    await h.admin.query("update togiva.pos_transactions set status = 'partially_refunded', refunded_minor = 1000 where id = $1", [txnId]);
    await runJobs();
    expect((await wallet(m.user)).availablePoints).toBe(20);
    // The same POS update delivered twice changes nothing.
    await h.admin.query("update togiva.pos_transactions set status = 'paid' where id = $1", [txnId]);
    await h.admin.query("update togiva.pos_transactions set status = 'partially_refunded' where id = $1", [txnId]);
    await runJobs();
    expect((await wallet(m.user)).availablePoints).toBe(20);
    await h.admin.query("update togiva.pos_transactions set status = 'voided' where id = $1", [txnId]);
    await runJobs();
    const w = await wallet(m.user);
    expect(w.availablePoints).toBe(0);
    expect(w.qualification.progress).toBe(0);
    const ledger = await h.admin.query("select entry_type, points from togiva.loyalty_ledger where source_id = $1 order by id", [txnId]);
    expect(ledger.rows).toEqual([{ entry_type: "earn", points: "30" }, { entry_type: "refund_reversal", points: "-10" }, { entry_type: "void_reversal", points: "-20" }]);
    const feed = (await h.call(m.user, "GET", `/v1/me/organizations/${s.org}/activity`)).body.items as ActivityItem[];
    expect(feed.map((f) => f.description)).toEqual(["Purchase voided", "Purchase refunded", "Purchase"]);
  });
});

describe("rewards and redemption", () => {
  it("lists rewards with server-side eligibility", async () => {
    const m = await member();
    await purchase(s.org, m.oc, 2500);
    const cheap = await addReward({ cost: 10, name: "Cheap" });
    const tiered = await addReward({ cost: 5, name: "Tiered", minTierRank: 2 });
    const elsewhere = await addReward({ cost: 1, name: "Elsewhere", locations: [s.l2] });
    const r = await h.call(m.user, "GET", `/v1/me/organizations/${s.org}/rewards?locationId=${s.l1}&limit=200`);
    expect(r.status).toBe(200);
    const byId = new Map((r.body.items as { id: string; eligibility: { reasons: string[] } }[]).map((i) => [i.id, i.eligibility.reasons]));
    expect(byId.get(cheap)).toEqual([]);
    expect(byId.get(tiered)).toEqual(["tier_required"]);
    expect(byId.get(elsewhere)).toEqual(["not_available_at_location"]);
  });

  it("holds a reward on the order and lets the cashier apply it once, at the right store", async () => {
    const m = await member();
    await purchase(s.org, m.oc, 3000);
    const reward = await addReward({ cost: 20, name: "Free Fries", stock: 5 });
    const idem = key();
    const added = await hold(m.user, "reward", reward, idem);
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    const item = OrderItem.parse(added.body);
    expect(item).toMatchObject({ kind: "reward", status: "held", pointsCost: 20, name: "Free Fries" });
    expect((await wallet(m.user)).availablePoints).toBe(10);

    const replay = await hold(m.user, "reward", reward, idem);
    expect(replay.status).toBe(200);
    expect(replay.body.id).toBe(item.id);
    expect((await wallet(m.user)).availablePoints).toBe(10);
    const second = await hold(m.user, "reward", await addReward({ cost: 1 }));
    expect(second.body.error.code).toBe("order_slot_taken");
    expect((await h.call(m.user, "GET", orderPath())).body).toMatchObject({ reward: { id: item.id }, deal: null });

    const co = await checkout(m.user);
    expect((await h.call(s.cashier2, "GET", `${co}/order`)).status).toBe(403);
    const order = CheckoutOrder.parse((await h.call(s.cashier, "GET", `${co}/order`)).body);
    expect(order.customer.firstName).toBe("Casey");
    expect(order.items.map((i) => [i.id, i.status])).toEqual([[item.id, "held"]]);

    const [a, b] = await Promise.all([
      h.call(s.cashier, "POST", `${co}/order/items/${item.id}/apply`),
      h.call(s.cashier, "POST", `${co}/order/items/${item.id}/apply`),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    expect([a.body, b.body].find((x) => x.status)).toMatchObject({ status: "applied" });
    expect((await h.call(s.cashier, "GET", `${co}/order`)).body.items[0].status).toBe("applied");
    expect((await h.call(m.user, "DELETE", `${orderPath()}/items/${item.id}`)).body.error.code).toBe("order_item_unavailable");
    expect((await h.call(m.user, "GET", orderPath())).body).toEqual({ reward: null, deal: null });
    const inv = await h.admin.query("select quantity_reserved, quantity_redeemed from togiva.reward_inventory where reward_id = $1", [reward]);
    expect(inv.rows[0]).toEqual({ quantity_reserved: 0, quantity_redeemed: 1 });
    expect((await wallet(m.user)).availablePoints).toBe(10);
  });

  it("only shows and applies items held for the cashier's store, on the cashier's own checkout", async () => {
    const m = await member();
    await purchase(s.org, m.oc, 3000);
    const item = (await hold(m.user, "reward", await addReward({ cost: 5 }), key(), s.l2)).body;
    const co = await checkout(m.user);
    expect((await h.call(s.cashier, "GET", `${co}/order`)).body.items).toEqual([]);
    expect((await h.call(s.cashier, "POST", `${co}/order/items/${item.id}/apply`)).body.error.code).toBe("order_item_unavailable");
    expect((await h.call(s.gm, "GET", `${co}/order`)).body.error.code).toBe("connection_code_not_reserved_by_you");
    const stranger = await member();
    const theirs = (await hold(stranger.user, "reward", await addReward({ cost: 0 }))).body;
    expect((await h.call(s.cashier, "POST", `${co}/order/items/${theirs.id}/apply`)).status).toBe(404);
  });

  it("refuses when points are short, and returns points when a hold is removed or expires", async () => {
    const m = await member();
    await purchase(s.org, m.oc, 1500);
    const big = await addReward({ cost: 500 });
    expect((await hold(m.user, "reward", big)).body.error.code).toBe("insufficient_points");

    const small = await addReward({ cost: 10 });
    const one = (await hold(m.user, "reward", small)).body;
    expect((await wallet(m.user)).availablePoints).toBe(5);
    expect((await h.call(m.user, "DELETE", `${orderPath()}/items/${one.id}`)).status).toBe(204);
    expect((await wallet(m.user)).availablePoints).toBe(15);

    const two = (await hold(m.user, "reward", small)).body;
    const co = await checkout(m.user);
    await h.admin.query("update togiva.reward_redemptions set expires_at = now() - interval '1 second' where id = $1", [two.id]);
    expect((await h.call(s.cashier, "POST", `${co}/order/items/${two.id}/apply`)).body.error.code).toBe("order_item_unavailable");
    await h.admin.query("select togiva.enqueue_job('loyalty.redemptions.sweep', '{}'::jsonb, null, $1)", [key()]);
    await runJobs();
    expect((await wallet(m.user)).availablePoints).toBe(15);
    const mine = (await h.call(m.user, "GET", `/v1/me/organizations/${s.org}/redemptions`)).body.items as { id: string; status: string }[];
    expect(mine.map((x) => x.status)).toEqual(["expired", "cancelled"]);
    // A new hold is allowed once the old one has lapsed.
    expect((await hold(m.user, "reward", small)).status).toBe(201);
  });
});

describe("deals and the sign-up gift", () => {
  it("grants the sign-up gift at enrollment and lets it be used once", async () => {
    const gift = await addDeal({ name: "Free milk tea", audience: "new_members", validDays: 7 });
    const user = await h.fixtures.user({ firstName: "Newbie" });
    const joined = await h.call(user, "POST", `/v1/me/organizations/${s.org}/enrollment`, { firstName: "Newbie" });
    expect(joined.status, JSON.stringify(joined.body)).toBe(201);
    const list = (await h.call(user, "GET", `/v1/me/organizations/${s.org}/deals?locationId=${s.l1}`)).body.items as DealSummary[];
    const g = list.find((d) => d.id === gift)!;
    expect(g).toMatchObject({ welcomeGift: true, dealType: "free_item", eligibility: { eligible: true, reasons: [] } });
    const days = (Date.parse(g.expiresAt!) - Date.now()) / 86_400_000;
    expect(days).toBeGreaterThan(6.9);
    expect(days).toBeLessThan(7.1);

    const item = OrderItem.parse((await hold(user, "deal", gift)).body);
    expect(item).toMatchObject({ kind: "deal", status: "held", pointsCost: 0, deal: { dealType: "free_item" } });
    const other = await addDeal({ name: "Other deal" });
    expect((await hold(user, "deal", other)).body.error.code).toBe("order_slot_taken");

    const co = await checkout(user);
    expect((await h.call(s.cashier, "GET", `${co}/order`)).body.items.map((i: OrderItem) => i.name)).toEqual(["Free milk tea"]);
    expect((await h.call(s.cashier, "POST", `${co}/order/items/${item.id}/apply`)).body.status).toBe("applied");
    const after = (await h.call(user, "GET", `/v1/me/organizations/${s.org}/deals`)).body.items as DealSummary[];
    expect(after.find((d) => d.id === gift)).toBeUndefined();
    expect((await hold(user, "deal", gift)).body.error.code).toBe("deal_unavailable");

    // Members who joined before the gift existed never see it.
    const old = await member();
    const theirs = (await h.call(old.user, "GET", `/v1/me/organizations/${s.org}/deals`)).body.items as DealSummary[];
    expect(theirs.find((d) => d.id === gift)).toBeUndefined();
    expect((await hold(old.user, "deal", gift)).status).toBe(404);
  });

  it("stops offering an unused gift after its window", async () => {
    const gift = await addDeal({ name: "Lapsing gift", audience: "new_members", validDays: 7 });
    const user = await h.fixtures.user({ firstName: "Late" });
    await h.call(user, "POST", `/v1/me/organizations/${s.org}/enrollment`, { firstName: "Late" });
    await h.admin.query("update togiva.member_deals set expires_at = now() - interval '1 minute' where deal_id = $1", [gift]);
    const list = (await h.call(user, "GET", `/v1/me/organizations/${s.org}/deals`)).body.items as DealSummary[];
    expect(list.find((d) => d.id === gift)).toBeUndefined();
    const r = await hold(user, "deal", gift);
    expect(r.body.error.code).toBe("deal_unavailable");
    expect(r.body.error.details.reasons).toEqual(["expired"]);
    await h.admin.query("select togiva.enqueue_job('loyalty.redemptions.sweep', '{}'::jsonb, null, $1)", [key()]);
    await runJobs();
    expect((await h.admin.query("select status from togiva.member_deals where deal_id = $1", [gift])).rows[0]!.status).toBe("expired");
  });

  it("enforces store availability and per-member limits", async () => {
    const m = await member();
    const deal = await addDeal({ name: "$1 off", type: "amount_off", amountMinor: 100, limit: 1 });
    const l2only = await addDeal({ name: "Store two only", locations: [s.l2] });
    const list = (await h.call(m.user, "GET", `/v1/me/organizations/${s.org}/deals?locationId=${s.l1}`)).body.items as DealSummary[];
    expect(list.find((d) => d.id === l2only)!.eligibility!.reasons).toEqual(["not_available_at_location"]);
    expect(list.find((d) => d.id === deal)).toMatchObject({ amountMinor: 100, currency: "USD", welcomeGift: false });
    expect((await hold(m.user, "deal", l2only)).body.error.code).toBe("deal_unavailable");

    const item = (await hold(m.user, "deal", deal)).body;
    const co = await checkout(m.user);
    expect((await h.call(s.cashier, "POST", `${co}/order/items/${item.id}/apply`)).status).toBe(200);
    const again = await hold(m.user, "deal", deal);
    expect(again.body.error.code).toBe("deal_unavailable");
    expect(again.body.error.details.reasons).toEqual(["limit_reached"]);
  });
});

describe("points expiry after inactivity", () => {
  it("expires the available balance after the configured months without a purchase, once", async () => {
    const org = await h.fixtures.organization({ slug: "expiry-org" });
    const p = await createProgram(org, { inactivityExpiryMonths: 12 });
    const account = async (lastEarn: string) => {
      const c = await h.fixtures.customer(org);
      const a = await h.admin.query<{ id: string }>(
        "insert into togiva.loyalty_accounts (organization_id, organization_customer_id, loyalty_program_id, opened_at) values ($1, $2, $3, now() - interval '2 years') returning id",
        [org, c.organizationCustomerId, p.programId]);
      await h.admin.query(
        `insert into togiva.loyalty_ledger (organization_id, loyalty_account_id, entry_type, points, source_type, source_id, idempotency_key, occurred_at)
         values ($1, $2, 'earn', 500, 'migration', $5, $3, now() - $4::interval)`,
        [org, a.rows[0]!.id, key(), lastEarn, a.rows[0]!.id]);
      await h.admin.query("select togiva.refresh_loyalty_projection($1)", [a.rows[0]!.id]);
      return { id: a.rows[0]!.id, user: c.userId };
    };
    const idle = await account("13 months");
    const active = await account("11 months");
    for (let i = 0; i < 2; i++) {
      await h.admin.query("select togiva.enqueue_job('loyalty.points.expire_inactive', '{}'::jsonb, null, $1)", [key()]);
      await runJobs();
    }
    const entries = async (id: string) => (await h.admin.query("select entry_type, points from togiva.loyalty_ledger where loyalty_account_id = $1 order by id", [id])).rows;
    expect(await entries(idle.id)).toEqual([{ entry_type: "earn", points: "500" }, { entry_type: "expiration", points: "-500" }]);
    expect(await entries(active.id)).toEqual([{ entry_type: "earn", points: "500" }]);
    expect((await wallet(idle.user, org)).availablePoints).toBe(0);
  });
});

describe("adjustments", () => {
  it("needs a second person to approve before the balance changes", async () => {
    const m = await member();
    const req = await h.call(s.gm, "POST", `/v1/organizations/${s.org}/locations/${s.l1}/loyalty/adjustments`, { organizationCustomerId: m.oc, points: 15, reason: "Missed scan on receipt 1234" });
    expect(req.status, JSON.stringify(req.body)).toBe(201);
    expect(req.body).toMatchObject({ status: "pending", locationId: s.l1 });
    expect((await wallet(m.user)).availablePoints).toBe(0);
    // Store staff without loyalty.adjust.request, and managers without approve rights, are refused.
    expect((await h.call(s.cashier, "POST", `/v1/organizations/${s.org}/locations/${s.l1}/loyalty/adjustments`, { organizationCustomerId: m.oc, points: 5, reason: "trying it" })).status).toBe(403);
    expect((await h.call(s.gm, "POST", `/v1/organizations/${s.org}/loyalty/adjustments/${req.body.id}/decision`, { decision: "approve" })).status).toBe(403);

    const approved = await h.call(s.admin1, "POST", `/v1/organizations/${s.org}/loyalty/adjustments/${req.body.id}/decision`, { decision: "approve" });
    expect(approved.status).toBe(200);
    expect(approved.body).toMatchObject({ status: "applied", reviewedBy: s.admin1 });
    expect((await wallet(m.user)).availablePoints).toBe(15);
    expect((await h.call(s.admin2, "POST", `/v1/organizations/${s.org}/loyalty/adjustments/${req.body.id}/decision`, { decision: "reject" })).body.error.code).toBe("conflict");

    const own = await h.call(s.admin1, "POST", `/v1/organizations/${s.org}/loyalty/adjustments`, { organizationCustomerId: m.oc, points: -100, reason: "Self-approval attempt" });
    expect((await h.call(s.admin1, "POST", `/v1/organizations/${s.org}/loyalty/adjustments/${own.body.id}/decision`, { decision: "approve" })).status).toBe(403);
    expect((await h.call(s.admin2, "POST", `/v1/organizations/${s.org}/loyalty/adjustments/${own.body.id}/decision`, { decision: "approve" })).body.error.code).toBe("insufficient_points");
    const list = await h.call(s.admin2, "GET", `/v1/organizations/${s.org}/loyalty/adjustments?status=pending`);
    expect(list.body.items.map((i: { id: string }) => i.id)).toContain(own.body.id);
    const feed = (await h.call(m.user, "GET", `/v1/me/organizations/${s.org}/activity`)).body.items as ActivityItem[];
    expect(feed[0]).toMatchObject({ kind: "adjustment", points: 15, description: "Points adjustment" });
  });
});

describe("ledger reconciliation", () => {
  it("rebuilds drifted balance projections and records the drift", async () => {
    const m = await member();
    await purchase(s.org, m.oc, 1000);
    await h.admin.query("update togiva.loyalty_balance_projections p set available_points = 999 from togiva.loyalty_accounts a where a.id = p.loyalty_account_id and a.organization_customer_id = $1", [m.oc]);
    await h.admin.query("select togiva.enqueue_job('loyalty.reconcile', '{}'::jsonb, null, $1)", [key()]);
    await runJobs();
    const p = await h.admin.query("select available_points from togiva.loyalty_balance_projections p join togiva.loyalty_accounts a on a.id = p.loyalty_account_id where a.organization_customer_id = $1", [m.oc]);
    expect(p.rows[0].available_points).toBe("10");
    const errs = await h.admin.query("select count(*)::int as n from togiva.integration_errors where error_code = 'loyalty_projection_drift'");
    expect(errs.rows[0].n).toBe(1);
  });

  it("keeps the ledger append-only", async () => {
    await expect(h.admin.query("update togiva.loyalty_ledger set points = points + 1")).rejects.toThrow(/append-only/);
  });
});
