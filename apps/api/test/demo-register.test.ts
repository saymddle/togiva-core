import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DemoRegisterSetting, DemoSale, LocationRegister, Wallet } from "@togiva/shared-types";
import { createHarness, type Harness } from "./harness.js";

// Synthetic program values for the test, not any client's program.
let h: Harness;
const s = {} as Record<"org" | "l1" | "l2" | "admin" | "analyst" | "gm" | "cashier" | "cashier2", string>;
const key = () => `idem-${randomUUID()}`;
const reg = (loc = s.l1) => `/v1/organizations/${s.org}/locations/${loc}/demo-register/sales`;

async function runJobs() {
  for (let i = 0; i < 20; i++) {
    await h.admin.query("update togiva.background_jobs set run_at = now() where status in ('pending', 'failed')");
    if ((await h.worker.runOnce()) === 0) return;
  }
}

beforeAll(async () => {
  h = await createHarness();
  s.org = await h.fixtures.organization({ slug: "demo-register-org" });
  s.l1 = await h.fixtures.location(s.org, { name: "Store One" });
  s.l2 = await h.fixtures.location(s.org, { name: "Store Two" });
  const p = await h.admin.query<{ id: string }>("insert into togiva.loyalty_programs (organization_id, name, status, currency) values ($1, 'Test Program', 'active', 'USD') returning id", [s.org]);
  const config = {
    eligibleAmount: { include: ["subtotal", "discount"], excludeProductRefs: [], excludeCategories: [] },
    rounding: "floor", pointsExpireAfterMonths: null, qualification: { metric: "qualifying_spend", period: "calendar_year" },
    pendingPeriodSeconds: 0, earningLocations: "all_participating",
  };
  const v = await h.admin.query<{ id: string }>(
    "insert into togiva.loyalty_program_versions (organization_id, loyalty_program_id, version, status, config, effective_from, published_at) values ($1, $2, 1, 'published', $3, now() - interval '1 day', now()) returning id",
    [s.org, p.rows[0]!.id, JSON.stringify(config)]);
  await h.admin.query(
    "insert into togiva.loyalty_earning_rules (organization_id, program_version_id, rule_type, name, priority, points_per_unit) values ($1, $2, 'base_rate', 'Base', 100, 1)",
    [s.org, v.rows[0]!.id]);
  s.admin = await h.fixtures.user();
  await h.fixtures.orgMember(s.org, s.admin, "corporate_admin");
  s.analyst = await h.fixtures.user();
  await h.fixtures.orgMember(s.org, s.analyst, "corporate_analyst");
  s.gm = await h.fixtures.user();
  await h.fixtures.locationStaff(s.org, s.l1, s.gm, "general_manager");
  s.cashier = await h.fixtures.user({ firstName: "Cashier" });
  await h.fixtures.locationStaff(s.org, s.l1, s.cashier, "store_employee");
  s.cashier2 = await h.fixtures.user();
  await h.fixtures.locationStaff(s.org, s.l2, s.cashier2, "store_employee");
});
afterAll(async () => h?.close());

const sale = (user: string, items = [{ name: "Classic", quantity: 2, unitPriceMinor: 550 }], extra: object = {}, loc = s.l1) =>
  h.call(user, "POST", reg(loc), { items, idempotencyKey: key(), ...extra });

describe("demo register", () => {
  it("is off until corporate turns it on, and only corporate can", async () => {
    expect(LocationRegister.parse((await h.call(s.cashier, "GET", `/v1/organizations/${s.org}/locations/${s.l1}/register`)).body)).toEqual({ provider: null, demo: false });
    expect((await sale(s.cashier)).status).toBe(409);
    const path = `/v1/organizations/${s.org}/demo-register`;
    expect((await h.call(s.gm, "PUT", path, { enabled: true })).status).toBe(403);
    expect((await h.call(s.analyst, "PUT", path, { enabled: true })).status).toBe(403);
    expect(DemoRegisterSetting.parse((await h.call(s.analyst, "GET", path)).body).enabled).toBe(false);
    const on = await h.call(s.admin, "PUT", path, { enabled: true });
    expect(on.status, JSON.stringify(on.body)).toBe(200);
    expect(DemoRegisterSetting.parse(on.body).enabled).toBe(true);
    expect((await h.call(s.cashier, "GET", `/v1/organizations/${s.org}/locations/${s.l1}/register`)).body).toEqual({ provider: "demo", demo: true });
    // Cashiers of another store can't ring up here.
    expect((await sale(s.cashier2)).status).toBe(403);
  });

  it("rings up a sale with an order number, once per key", async () => {
    const body = { items: [{ name: "Classic", quantity: 2, unitPriceMinor: 550 }, { name: "Milk Tea", quantity: 1, unitPriceMinor: 650 }], discountMinor: 100, taxMinor: 120, idempotencyKey: key() };
    const r = await h.call(s.cashier, "POST", reg(), body);
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const a = DemoSale.parse(r.body);
    expect(a).toMatchObject({ subtotalMinor: 1750, discountMinor: 100, taxMinor: 120, totalMinor: 1770, status: "paid", member: null, link: null, points: null });
    expect(a.items.map((i) => i.totalMinor)).toEqual([1100, 650]);
    expect(Number(a.orderNumber)).toBeGreaterThan(1000);
    const again = DemoSale.parse((await h.call(s.cashier, "POST", reg(), body)).body);
    expect(again.id).toBe(a.id);
    const b = DemoSale.parse((await sale(s.cashier2, undefined, {}, s.l2)).body);
    expect(Number(b.orderNumber)).toBe(Number(a.orderNumber) + 1);
    expect((await sale(s.cashier, [{ name: "X", quantity: 1, unitPriceMinor: 100 }], { discountMinor: 200 })).status).toBe(400);
    const list = await h.call(s.cashier, "GET", reg());
    expect(list.body.items.map((x: DemoSale) => x.id)).toContain(a.id);
    expect(list.body.items.map((x: DemoSale) => x.id)).not.toContain(b.id);
  });

  it("earns points when a member is linked to the order, and takes them back on refund", async () => {
    const m = await h.fixtures.customer(s.org);
    const issued = await h.call(m.userId, "POST", `/v1/me/organizations/${s.org}/connection-codes`, { locationId: s.l1 });
    const look = await h.call(s.cashier, "POST", `/v1/organizations/${s.org}/locations/${s.l1}/connection-codes/lookup`, { code: issued.body.code, idempotencyKey: key() });
    expect(look.status, JSON.stringify(look.body)).toBe(200);

    // Cashier links first, rings up second: the waiting link still confirms.
    const max = await h.admin.query<{ n: string }>("select max(external_order_id::bigint) as n from togiva.pos_transactions where organization_id = $1 and provider_code = 'demo'", [s.org]);
    const nextNumber = String(Number(max.rows[0]!.n) + 1);
    const link = await h.call(s.cashier, "POST", `/v1/organizations/${s.org}/locations/${s.l1}/connection-reservations/${look.body.reservationId}/associate`,
      { method: "order_reference", provider: "demo", externalOrderId: nextNumber, idempotencyKey: key() });
    expect(link.status, JSON.stringify(link.body)).toBe(201);
    await h.admin.query("update togiva.background_jobs set run_at = now() where status in ('pending', 'failed')");
    await h.worker.runOnce(); // finds no sale yet and backs off
    const paid = DemoSale.parse((await sale(s.cashier, [{ name: "Corn Dog", quantity: 3, unitPriceMinor: 650 }])).body);
    expect(paid.orderNumber).toBe(nextNumber);
    expect(paid.link).toBe("waiting");
    await runJobs();

    const after = DemoSale.parse((await h.call(s.cashier, "GET", reg())).body.items.find((x: DemoSale) => x.id === paid.id));
    expect(after).toMatchObject({ link: "earned", points: 19, member: { membershipNumberLast4: expect.any(String) } });
    const w = Wallet.parse((await h.call(m.userId, "GET", `/v1/me/organizations/${s.org}/wallet`)).body);
    expect(w.availablePoints).toBe(19);

    expect((await h.call(s.cashier, "POST", `${reg()}/${paid.id}/refund`)).status).toBe(403);
    const refunded = await h.call(s.gm, "POST", `${reg()}/${paid.id}/refund`);
    expect(refunded.status, JSON.stringify(refunded.body)).toBe(200);
    expect(DemoSale.parse(refunded.body)).toMatchObject({ status: "refunded", refundedMinor: 1950 });
    expect((await h.call(s.gm, "POST", `${reg()}/${paid.id}/refund`)).status).toBe(409);
    await runJobs();
    expect(Wallet.parse((await h.call(m.userId, "GET", `/v1/me/organizations/${s.org}/wallet`)).body).availablePoints).toBe(0);
    const final = DemoSale.parse((await h.call(s.cashier, "GET", reg())).body.items.find((x: DemoSale) => x.id === paid.id));
    expect(final.points).toBe(0);
  });

  it("can't be turned on while a real register is connected, and turning it off stops new sales", async () => {
    const path = `/v1/organizations/${s.org}/demo-register`;
    expect(DemoRegisterSetting.parse((await h.call(s.admin, "PUT", path, { enabled: false })).body).enabled).toBe(false);
    expect((await sale(s.cashier)).status).toBe(409);
    expect((await h.call(s.cashier, "GET", reg())).status).toBe(200);
    await h.admin.query(
      "insert into togiva.pos_connections (organization_id, provider_code, environment, merchant_external_id, status) values ($1, 'clover', 'sandbox', $2, 'active')",
      [s.org, `m-${randomUUID().slice(0, 8)}`]);
    expect((await h.call(s.admin, "PUT", path, { enabled: true })).status).toBe(409);
    expect((await h.call(s.cashier, "GET", `/v1/organizations/${s.org}/locations/${s.l1}/register`)).body).toEqual({ provider: "clover", demo: false });
  });
});
