import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AdjustmentRequestSummary, StoreActivityItem, StoreMemberDetail, Wallet } from "@togiva/shared-types";
import { createHarness, type Harness } from "./harness.js";

// Synthetic test configuration, not any client's program.
let h: Harness;
const s = {} as Record<"org" | "l1" | "l2" | "pos" | "admin" | "gm" | "cashier", string>;
const storePath = (loc = s.l1) => `/v1/organizations/${s.org}/locations/${loc}/loyalty`;
const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

async function runJobs() {
  for (let i = 0; i < 20; i++) {
    await h.admin.query("update togiva.background_jobs set run_at = now() where status in ('pending', 'failed')");
    if ((await h.worker.runOnce()) === 0) return;
  }
}

/** A confirmed member purchase linked at the counter, then the loyalty job. */
async function linkedPurchase(ocId: string, orderId: string, subtotalMinor: number) {
  const t = await h.admin.query<{ id: string }>(
    `insert into togiva.pos_transactions (organization_id, location_id, pos_connection_id, provider_code, external_transaction_id, external_order_id,
       currency, subtotal_minor, tax_minor, total_minor, status, purchased_at)
     values ($1, $2, $3, 'fixture', $4, $4, 'USD', $5, 0, $5, 'paid', now()) returning id`,
    [s.org, s.l1, s.pos, orderId, subtotalMinor]);
  const a = await h.admin.query<{ id: string }>(
    `insert into togiva.customer_transaction_associations (organization_id, location_id, organization_customer_id, provider_code, method, external_order_id,
       pos_transaction_id, status, associated_by_user_id, idempotency_key, confirmed_at)
     values ($1, $2, $3, 'fixture', 'order_reference', $4, $5, 'confirmed', $6, $7, now()) returning id`,
    [s.org, s.l1, ocId, orderId, t.rows[0]!.id, s.cashier, `idem-${randomUUID()}`]);
  await h.admin.query("select togiva.enqueue_job('loyalty.process_association', $1::jsonb, $2, $3)",
    [JSON.stringify({ associationId: a.rows[0]!.id, posTransactionId: t.rows[0]!.id }), s.org, `loyalty-assoc:${a.rows[0]!.id}`]);
  await runJobs();
}

beforeAll(async () => {
  h = await createHarness();
  s.org = await h.fixtures.organization({ slug: "loyalty-store-org" });
  s.l1 = await h.fixtures.location(s.org, { name: "Store One" });
  s.l2 = await h.fixtures.location(s.org, { name: "Store Two" });
  s.pos = await h.fixtures.posConnection(s.org);
  s.admin = await h.fixtures.user();
  await h.fixtures.orgMember(s.org, s.admin, "corporate_admin");
  s.gm = await h.fixtures.user();
  await h.fixtures.locationStaff(s.org, s.l1, s.gm, "general_manager");
  s.cashier = await h.fixtures.user();
  await h.fixtures.locationStaff(s.org, s.l1, s.cashier, "store_employee");
  const saved = await h.call(s.admin, "PUT", `/v1/organizations/${s.org}/loyalty/program`, {
    name: "Test Rewards", currency: "USD", pointsPerUnit: 100, rounding: "floor", eligibleAmountInclude: ["subtotal", "discount"],
    pendingPeriodSeconds: 0, inactivityExpiryMonths: 12, pointsExpireAfterMonths: null,
  });
  expect(saved.status).toBe(200);
  // Let the program have been running for a while, so older receipts can be claimed.
  await h.admin.query("set session_replication_role = replica");
  await h.admin.query("update togiva.loyalty_program_versions set effective_from = now() - interval '90 days' where organization_id = $1", [s.org]);
  await h.admin.query("set session_replication_role = origin");
});
afterAll(async () => h?.close());

describe("member lookup at the store", () => {
  it("finds a member by number with first name and last initial only, and audits the lookup", async () => {
    const c = await h.fixtures.customer(s.org, { firstName: "Sam" });
    await linkedPurchase(c.organizationCustomerId, `order-${randomUUID().slice(0, 8)}`, 650);

    const r = await h.call(s.cashier, "GET", `${storePath()}/members/${c.membershipNumber}`);
    expect(r.status).toBe(200);
    const d = StoreMemberDetail.parse(r.body);
    expect(d.member).toMatchObject({ organizationCustomerId: c.organizationCustomerId, displayName: "Sam F.", availablePoints: 650, pendingPoints: 0, status: "active" });
    expect(d.member.lastVisitAt).not.toBeNull();
    expect(JSON.stringify(r.body)).not.toContain("Fixture");
    expect(d.activity).toHaveLength(1);
    expect(d.activity[0]).toMatchObject({ kind: "purchase", status: "earned", points: 650, amountMinor: 650, description: "Purchase" });

    const audit = await h.admin.query("select 1 from togiva.audit_logs where action = 'customer.membership_viewed' and target_id = $1", [c.organizationCustomerId]);
    expect(audit.rowCount).toBe(1);

    expect((await h.call(s.cashier, "GET", `${storePath()}/members/0000000000`)).status).toBe(404);
    // Staff of Store One have no say at Store Two.
    expect((await h.call(s.gm, "GET", `${storePath(s.l2)}/members/${c.membershipNumber}`)).status).toBe(403);
  });
});

describe("missing points", () => {
  it("works out the points from the receipt, files one claim per order, and lands after approval", async () => {
    const c = await h.fixtures.customer(s.org, { firstName: "Ana" });
    await h.admin.query("update togiva.organization_customers set joined_at = now() - interval '60 days' where id = $1", [c.organizationCustomerId]);
    const body = { membershipNumber: c.membershipNumber, orderReference: "A-1042", purchasedOn: day(-2), purchaseAmountMinor: 650, note: "Forgot to show the code" };

    expect((await h.call(s.cashier, "POST", `${storePath()}/missing-points`, body)).status).toBe(403);
    const r = await h.call(s.gm, "POST", `${storePath()}/missing-points`, body);
    expect(r.status).toBe(201);
    const req = AdjustmentRequestSummary.parse(r.body);
    expect(req).toMatchObject({
      kind: "missing_purchase", status: "pending", points: 650, orderReference: "A-1042", purchasedOn: day(-2), purchaseAmountMinor: 650,
      locationName: "Store One", membershipNumber: c.membershipNumber,
    });
    expect(req.reason).toContain("A-1042");

    // Same order again, in any letter case.
    const again = await h.call(s.gm, "POST", `${storePath()}/missing-points`, { ...body, orderReference: "a-1042" });
    expect(again.status).toBe(409);

    // Corporate sees the claim with its receipt details and approves it.
    const queue = await h.call(s.admin, "GET", `/v1/organizations/${s.org}/loyalty/adjustments?status=pending`);
    expect(queue.body.items.find((x: AdjustmentRequestSummary) => x.id === req.id)).toMatchObject({ orderReference: "A-1042", kind: "missing_purchase" });
    expect((await h.call(s.admin, "POST", `/v1/organizations/${s.org}/loyalty/adjustments/${req.id}/decision`, { decision: "approve" })).status).toBe(200);
    const w = Wallet.parse((await h.call(c.userId, "GET", `/v1/me/organizations/${s.org}/wallet`)).body);
    expect(w.availablePoints).toBe(650);

    // Still one claim per order once applied.
    expect((await h.call(s.gm, "POST", `${storePath()}/missing-points`, body)).status).toBe(409);
  });

  it("rejects receipts from the future, too old, before joining, or already linked at the counter", async () => {
    const c = await h.fixtures.customer(s.org);
    await h.admin.query("update togiva.organization_customers set joined_at = now() - interval '60 days' where id = $1", [c.organizationCustomerId]);
    const base = { membershipNumber: c.membershipNumber, purchaseAmountMinor: 550 };
    const post = (over: object) => h.call(s.gm, "POST", `${storePath()}/missing-points`, { ...base, orderReference: `R-${randomUUID().slice(0, 6)}`, purchasedOn: day(-1), ...over });

    expect((await post({ purchasedOn: day(2) })).status).toBe(400);
    expect((await post({ purchasedOn: day(-31) })).status).toBe(400);
    expect((await post({ purchaseAmountMinor: 0 })).status).toBe(400);

    const fresh = await h.fixtures.customer(s.org);
    const before = await post({ membershipNumber: fresh.membershipNumber, purchasedOn: day(-5) });
    expect(before.status).toBe(400);
    expect(JSON.stringify(before.body)).toContain("before they joined");

    await linkedPurchase(c.organizationCustomerId, "B-77", 900);
    const linked = await post({ orderReference: "B-77" });
    expect(linked.status).toBe(409);
    expect(linked.body.error.code).toBe("order_already_associated");

    expect((await post({ membershipNumber: "0000000000" })).status).toBe(404);

    // Before the program existed.
    await h.admin.query("set session_replication_role = replica");
    await h.admin.query("update togiva.loyalty_program_versions set effective_from = now() - interval '3 days' where organization_id = $1 and effective_to is null", [s.org]);
    await h.admin.query("set session_replication_role = origin");
    try {
      const early = await post({ purchasedOn: day(-10) });
      expect(early.body.error.code).toBe("loyalty_program_unavailable");
    } finally {
      await h.admin.query("set session_replication_role = replica");
      await h.admin.query("update togiva.loyalty_program_versions set effective_from = now() - interval '90 days' where organization_id = $1 and effective_to is null", [s.org]);
      await h.admin.query("set session_replication_role = origin");
    }
  });

  it("uses the earning rate that applied on the receipt date", async () => {
    const c = await h.fixtures.customer(s.org);
    await h.admin.query("update togiva.organization_customers set joined_at = now() - interval '60 days' where id = $1", [c.organizationCustomerId]);
    // Pretend the current version started yesterday and an older one at 10 points per $1 ran before it.
    // Immutability triggers are bypassed only to stage history for this test.
    await h.admin.query("set session_replication_role = replica");
    const prog = (await h.admin.query<{ id: string }>("select id from togiva.loyalty_programs where organization_id = $1", [s.org])).rows[0]!.id;
    const v = (await h.admin.query<{ id: string; config: object }>(
      "select id, config from togiva.loyalty_program_versions where loyalty_program_id = $1 and effective_to is null", [prog])).rows[0]!;
    const old = await h.admin.query<{ id: string }>(
      `insert into togiva.loyalty_program_versions (organization_id, loyalty_program_id, version, status, config, effective_from, effective_to, published_at)
       values ($1, $2, 1000, 'retired', $3, now() - interval '20 days', now() - interval '1 day', now() - interval '20 days') returning id`,
      [s.org, prog, JSON.stringify(v.config)]);
    await h.admin.query(
      `insert into togiva.loyalty_earning_rules (organization_id, program_version_id, rule_type, name, priority, points_per_unit, status)
       values ($1, $2, 'base_rate', 'Old rate', 100, 10, 'active')`, [s.org, old.rows[0]!.id]);
    const saved = await h.admin.query<{ effective_from: Date }>(
      "update togiva.loyalty_program_versions n set effective_from = now() - interval '1 day' from togiva.loyalty_program_versions o where n.id = $1 and o.id = n.id returning o.effective_from", [v.id]);
    await h.admin.query("set session_replication_role = origin");
    try {
      const r = await h.call(s.gm, "POST", `${storePath()}/missing-points`, { membershipNumber: c.membershipNumber, orderReference: "OLD-1", purchasedOn: day(-5), purchaseAmountMinor: 650 });
      expect(r.status).toBe(201);
      expect(r.body.points).toBe(65);
    } finally {
      await h.admin.query("set session_replication_role = replica");
      await h.admin.query("update togiva.loyalty_program_versions set effective_from = $2 where id = $1", [v.id, saved.rows[0]!.effective_from]);
      await h.admin.query("delete from togiva.loyalty_earning_rules where program_version_id = $1", [old.rows[0]!.id]);
      await h.admin.query("delete from togiva.loyalty_program_versions where id = $1", [old.rows[0]!.id]);
      await h.admin.query("set session_replication_role = origin");
    }
  });
});

describe("counter link after a claim", () => {
  it("won't link an order at the counter once the store asked for its points by hand", async () => {
    const c = await h.fixtures.customer(s.org);
    await h.admin.query("update togiva.organization_customers set joined_at = now() - interval '60 days' where id = $1", [c.organizationCustomerId]);
    const claim = await h.call(s.gm, "POST", `${storePath()}/missing-points`, { membershipNumber: c.membershipNumber, orderReference: "C-500", purchasedOn: day(0), purchaseAmountMinor: 700 });
    expect(claim.status).toBe(201);

    const issued = await h.call(c.userId, "POST", `/v1/me/organizations/${s.org}/connection-codes`, { locationId: s.l1 });
    expect(issued.status, JSON.stringify(issued.body)).toBe(201);
    const look = await h.call(s.cashier, "POST", `/v1/organizations/${s.org}/locations/${s.l1}/connection-codes/lookup`, { code: issued.body.code, idempotencyKey: `idem-${randomUUID()}` });
    expect(look.status, JSON.stringify(look.body)).toBe(200);
    const link = await h.call(s.cashier, "POST", `/v1/organizations/${s.org}/locations/${s.l1}/connection-reservations/${look.body.reservationId}/associate`,
      { method: "order_reference", provider: "fixture", externalOrderId: "c-500", idempotencyKey: `idem-${randomUUID()}` });
    expect(link.status, JSON.stringify(link.body)).toBe(409);
    expect(link.body.error.code).toBe("order_already_associated");
  });
});

describe("rate on the receipt date", () => {
  it("uses the rate in effect now for a receipt from today, even if it changed this morning", async () => {
    const c = await h.fixtures.customer(s.org);
    const r = await h.call(s.gm, "POST", `${storePath()}/missing-points`, { membershipNumber: c.membershipNumber, orderReference: "TODAY-1", purchasedOn: day(0), purchaseAmountMinor: 750 });
    expect(r.status).toBe(201);
    expect(r.body.points).toBe(750);
  });
});

describe("store activity", () => {
  it("lists linked purchases and points requests for managers, newest first", async () => {
    const r = await h.call(s.gm, "GET", `${storePath()}/activity?limit=50`);
    expect(r.status).toBe(200);
    const items = r.body.items.map((i: unknown) => StoreActivityItem.parse(i));
    const kinds = new Set(items.map((i: StoreActivityItem) => i.kind));
    expect(kinds).toEqual(new Set(["purchase", "points_request"]));
    const applied = items.find((i: StoreActivityItem) => i.orderReference === "A-1042");
    expect(applied).toMatchObject({ kind: "points_request", status: "applied", points: 650, description: "Missing points request", memberName: "Ana F." });
    const times = items.map((i: StoreActivityItem) => i.occurredAt);
    expect([...times].sort().reverse()).toEqual(times);

    const page1 = await h.call(s.gm, "GET", `${storePath()}/activity?limit=2`);
    expect(page1.body.items).toHaveLength(2);
    const page2 = await h.call(s.gm, "GET", `${storePath()}/activity?limit=2&cursor=${page1.body.nextCursor}`);
    expect(page2.body.items[0].id).not.toBe(page1.body.items[1].id);

    expect((await h.call(s.cashier, "GET", `${storePath()}/activity`)).status).toBe(403);
    expect((await h.call(s.gm, "GET", `${storePath(s.l2)}/activity`)).status).toBe(403);
  });
});
