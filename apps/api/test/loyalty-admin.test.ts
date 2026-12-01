import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DealAdmin, DealSummary, LoyaltyProgramAdmin, RewardAdmin, Wallet } from "@togiva/shared-types";
import { createHarness, type Harness } from "./harness.js";

// Synthetic test configuration, not any client's program.
let h: Harness;
const s = {} as Record<"org" | "l1" | "l2" | "pos" | "admin" | "analyst" | "cashier", string>;
const key = () => `idem-${randomUUID()}`;
const programPath = () => `/v1/organizations/${s.org}/loyalty/program`;
const rewardsPath = () => `/v1/organizations/${s.org}/loyalty/rewards`;
const dealsPath = () => `/v1/organizations/${s.org}/deals`;

const settings = (over: object = {}) => ({
  name: "Test Rewards", currency: "USD", pointsPerUnit: 100, rounding: "floor", eligibleAmountInclude: ["subtotal", "discount"],
  pendingPeriodSeconds: 0, inactivityExpiryMonths: 12, pointsExpireAfterMonths: null, ...over,
});

async function runJobs() {
  for (let i = 0; i < 20; i++) {
    await h.admin.query("update togiva.background_jobs set run_at = now() where status in ('pending', 'failed')");
    if ((await h.worker.runOnce()) === 0) return;
  }
}

/** A confirmed member purchase, as association reconciliation leaves it, then the loyalty job. */
async function purchase(ocId: string, subtotalMinor: number) {
  const orderId = `order-${randomUUID().slice(0, 8)}`;
  const t = await h.admin.query<{ id: string }>(
    `insert into togiva.pos_transactions (organization_id, location_id, pos_connection_id, provider_code, external_transaction_id, external_order_id,
       currency, subtotal_minor, tax_minor, total_minor, status, purchased_at)
     values ($1, $2, $3, 'fixture', $4, $4, 'USD', $5, 0, $5, 'paid', now()) returning id`,
    [s.org, s.l1, s.pos, orderId, subtotalMinor]);
  const a = await h.admin.query<{ id: string }>(
    `insert into togiva.customer_transaction_associations (organization_id, location_id, organization_customer_id, provider_code, method, external_order_id,
       pos_transaction_id, status, associated_by_user_id, idempotency_key, confirmed_at)
     values ($1, $2, $3, 'fixture', 'order_reference', $4, $5, 'confirmed', $6, $7, now()) returning id`,
    [s.org, s.l1, ocId, orderId, t.rows[0]!.id, s.cashier, key()]);
  await h.admin.query("select togiva.enqueue_job('loyalty.process_association', $1::jsonb, $2, $3)",
    [JSON.stringify({ associationId: a.rows[0]!.id, posTransactionId: t.rows[0]!.id }), s.org, `loyalty-assoc:${a.rows[0]!.id}`]);
  await runJobs();
}

beforeAll(async () => {
  h = await createHarness();
  s.org = await h.fixtures.organization({ slug: "loyalty-admin-org" });
  s.l1 = await h.fixtures.location(s.org, { name: "Store One" });
  s.l2 = await h.fixtures.location(s.org, { name: "Store Two" });
  s.pos = await h.fixtures.posConnection(s.org);
  s.admin = await h.fixtures.user();
  await h.fixtures.orgMember(s.org, s.admin, "corporate_admin");
  s.analyst = await h.fixtures.user();
  await h.fixtures.orgMember(s.org, s.analyst, "corporate_analyst");
  s.cashier = await h.fixtures.user();
  await h.fixtures.locationStaff(s.org, s.l1, s.cashier, "store_employee");
});
afterAll(async () => h?.close());

describe("program settings", () => {
  it("creates the program on first save and publishes a new version on each save", async () => {
    expect((await h.call(s.analyst, "GET", programPath())).body).toEqual({ program: null });
    expect((await h.call(s.cashier, "GET", programPath())).status).toBe(403);
    expect((await h.call(s.analyst, "PUT", programPath(), settings())).status).toBe(403);

    const first = await h.call(s.admin, "PUT", programPath(), settings());
    expect(first.status, JSON.stringify(first.body)).toBe(200);
    const p1 = LoyaltyProgramAdmin.parse(first.body);
    expect(p1).toMatchObject({ status: "active", currency: "USD", version: 1, otherRuleCount: 0, tierCount: 0 });
    expect(p1.settings).toEqual({ name: "Test Rewards", pointsPerUnit: 100, rounding: "floor", eligibleAmountInclude: ["subtotal", "discount"],
      pendingPeriodSeconds: 0, inactivityExpiryMonths: 12, pointsExpireAfterMonths: null });
    expect(LoyaltyProgramAdmin.parse((await h.call(s.analyst, "GET", programPath())).body.program)).toEqual(p1);

    const c = await h.fixtures.customer(s.org);
    await purchase(c.organizationCustomerId, 550);
    const w1 = Wallet.parse((await h.call(c.userId, "GET", `/v1/me/organizations/${s.org}/wallet`)).body);
    expect(w1.availablePoints).toBe(550);

    // A bonus rule and a tier added to the live version carry over to the next one.
    await h.admin.query(
      `insert into togiva.loyalty_earning_rules (organization_id, program_version_id, rule_type, name, bonus_points)
       select organization_id, id, 'fixed_bonus', 'Visit bonus', 7 from togiva.loyalty_program_versions where loyalty_program_id = $1 and version = 1`, [p1.id]);
    await h.admin.query(
      `insert into togiva.loyalty_tiers (organization_id, program_version_id, rank, name, qualification_threshold)
       select organization_id, id, 1, 'Member', 0 from togiva.loyalty_program_versions where loyalty_program_id = $1 and version = 1`, [p1.id]);

    const second = await h.call(s.admin, "PUT", programPath(), settings({ pointsPerUnit: 200, inactivityExpiryMonths: null }));
    expect(second.status, JSON.stringify(second.body)).toBe(200);
    expect(second.body).toMatchObject({ version: 2, otherRuleCount: 1, tierCount: 1, settings: { pointsPerUnit: 200, inactivityExpiryMonths: null } });
    const versions = await h.admin.query("select version, status, effective_to is not null as ended from togiva.loyalty_program_versions where loyalty_program_id = $1 order by version", [p1.id]);
    expect(versions.rows).toEqual([{ version: 1, status: "retired", ended: true }, { version: 2, status: "published", ended: false }]);

    await purchase(c.organizationCustomerId, 550);
    const w2 = Wallet.parse((await h.call(c.userId, "GET", `/v1/me/organizations/${s.org}/wallet`)).body);
    expect(w2.availablePoints).toBe(550 + 1100 + 7);

    const audit = await h.admin.query("select count(*)::int as n from togiva.audit_logs where organization_id = $1 and action = 'loyalty.program_published'", [s.org]);
    expect(audit.rows[0].n).toBe(2);
  });

  it("refuses to change the program's currency", async () => {
    const r = await h.call(s.admin, "PUT", programPath(), settings({ currency: "CAD" }));
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("validation_failed");
  });
});

describe("reward menu", () => {
  it("adds, reprices and moves a reward, and members see the change", async () => {
    expect((await h.call(s.analyst, "POST", rewardsPath(), { name: "Classic", category: "food", pointsCost: 5000 })).status).toBe(403);
    const created = await h.call(s.admin, "POST", rewardsPath(), {
      name: "Classic Dog", category: "food", pointsCost: 5000, status: "active", locationIds: [s.l1], posDiscountRef: "LOYALTY-CLASSIC",
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const r = RewardAdmin.parse(created.body);
    expect(r).toMatchObject({ pointsCost: 5000, status: "active", locationIds: [s.l1], holdTtlSeconds: 1800, posDiscountRef: "LOYALTY-CLASSIC" });

    const c = await h.fixtures.customer(s.org);
    const at = async (loc: string) => (await h.call(c.userId, "GET", `/v1/me/organizations/${s.org}/rewards?locationId=${loc}`)).body.items.find((x: { id: string }) => x.id === r.id);
    expect((await at(s.l2)).eligibility.reasons).toContain("not_available_at_location");

    const patched = await h.call(s.admin, "PATCH", `${rewardsPath()}/${r.id}`, { pointsCost: 5500, locationIds: null });
    expect(patched.status, JSON.stringify(patched.body)).toBe(200);
    expect(patched.body).toMatchObject({ name: "Classic Dog", pointsCost: 5500, locationIds: null, posDiscountRef: "LOYALTY-CLASSIC" });
    expect((await at(s.l2)).pointsCost).toBe(5500);

    const paused = await h.call(s.admin, "PATCH", `${rewardsPath()}/${r.id}`, { status: "paused" });
    expect(paused.body.status).toBe("paused");
    expect(await at(s.l1)).toBeUndefined();

    const list = await h.call(s.analyst, "GET", rewardsPath());
    expect(list.body.items.map((x: RewardAdmin) => x.id)).toContain(r.id);
  });

  it("rejects bad input", async () => {
    const bad = await h.call(s.admin, "POST", rewardsPath(), { name: "X", category: "food", pointsCost: 10, availableFrom: "2026-12-02T00:00:00Z", availableUntil: "2026-12-01T00:00:00Z" });
    expect(bad.body.error.code).toBe("validation_failed");
    const strange = await h.call(s.admin, "POST", rewardsPath(), { name: "X", category: "food", pointsCost: 10, locationIds: [randomUUID()] });
    expect(strange.body.error.code).toBe("validation_failed");
    expect((await h.call(s.admin, "PATCH", `${rewardsPath()}/${randomUUID()}`, { pointsCost: 1 })).status).toBe(404);
  });
});

describe("deals", () => {
  it("creates a sign-up gift that new members receive, and a deal for everyone", async () => {
    const gift = await h.call(s.admin, "POST", dealsPath(), {
      name: "Free Milk Tea", dealType: "free_item", audience: "new_members", validDaysAfterJoin: 7, perCustomerLimit: 1, status: "active", currency: "USD",
    });
    expect(gift.status, JSON.stringify(gift.body)).toBe(201);
    expect(DealAdmin.parse(gift.body)).toMatchObject({ audience: "new_members", validDaysAfterJoin: 7, perCustomerLimitPeriod: "lifetime", amountMinor: null });

    const off = await h.call(s.admin, "POST", dealsPath(), { name: "$3 Off", dealType: "amount_off", amountMinor: 300, currency: "USD", status: "draft", locationIds: [s.l2] });
    expect(off.status, JSON.stringify(off.body)).toBe(201);

    const user = await h.fixtures.user();
    expect((await h.call(user, "POST", `/v1/me/organizations/${s.org}/enrollment`, { firstName: "New" })).status).toBe(201);
    const seen = async () => (await h.call(user, "GET", `/v1/me/organizations/${s.org}/deals`)).body.items.map((d: DealSummary) => d.name);
    expect(await seen()).toEqual(["Free Milk Tea"]);

    const live = await h.call(s.admin, "PATCH", `${dealsPath()}/${off.body.id}`, { status: "active" });
    expect(live.body).toMatchObject({ status: "active", amountMinor: 300, locationIds: [s.l2] });
    expect((await seen()).sort()).toEqual(["$3 Off", "Free Milk Tea"]);
  });

  it("checks the terms each deal type needs, on create and on update", async () => {
    const missing = await h.call(s.admin, "POST", dealsPath(), { name: "Bad", dealType: "amount_off" });
    expect(missing.body.error.code).toBe("validation_failed");
    const ok = await h.call(s.admin, "POST", dealsPath(), { name: "Half", dealType: "percent_off", percentOff: 50 });
    expect(ok.status).toBe(201);
    const flip = await h.call(s.admin, "PATCH", `${dealsPath()}/${ok.body.id}`, { dealType: "fixed_price" });
    expect(flip.body.error.code).toBe("validation_failed");
    const gift = await h.call(s.admin, "PATCH", `${dealsPath()}/${ok.body.id}`, { audience: "new_members" });
    expect(gift.body.error.message).toMatch(/validDaysAfterJoin/);
    expect((await h.call(s.cashier, "GET", dealsPath())).status).toBe(403);
    expect((await h.call(s.cashier, "PATCH", `${dealsPath()}/${ok.body.id}`, { status: "active" })).status).toBe(403);
  });
});
