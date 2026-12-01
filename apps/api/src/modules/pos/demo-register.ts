import type { Queryable } from "@togiva/database";
import type { CreateDemoSaleRequest, DemoRegisterSetting, DemoSale, LocationRegister } from "@togiva/shared-types";
import { AppError } from "../../errors.js";

/*
 * Demo register: a stand-in POS for organizations whose real POS is not
 * connected yet. A sale rung up here is written exactly where a POS adapter
 * would write it (pos_transactions, provider "demo"), so the counter flow
 * (link the order number to a member), point awards, refunds and reversals all
 * run through the production pipeline. Switched on per organization by an
 * active "demo" pos_connection. Runs as the service role after the route's
 * permission check.
 */

const PROVIDER = "demo";
/** POS providers that never count as a real register. */
const NOT_REAL = ["demo", "fixture"];

interface DemoConnection { id: string; status: string; connected_at: Date | null }

async function demoConnection(tx: Queryable, organizationId: string, lock = false): Promise<DemoConnection | null> {
  const r = await tx.query<DemoConnection>(
    `select id, status, connected_at from togiva.pos_connections where organization_id = $1 and provider_code = $2${lock ? " for update" : ""}`,
    [organizationId, PROVIDER]);
  return r.rows[0] ?? null;
}

export async function getDemoRegister(tx: Queryable, organizationId: string): Promise<DemoRegisterSetting> {
  const c = await demoConnection(tx, organizationId);
  return { enabled: c?.status === "active", enabledAt: c?.connected_at?.toISOString() ?? null };
}

export async function setDemoRegister(tx: Queryable, actor: { userId: string }, organizationId: string, enabled: boolean): Promise<DemoRegisterSetting> {
  if (enabled) {
    const real = await tx.query<{ provider_code: string }>(
      "select provider_code from togiva.pos_connections where organization_id = $1 and status = 'active' and provider_code <> all($2) limit 1",
      [organizationId, NOT_REAL]);
    if (real.rows[0]) throw new AppError("conflict", `A real register (${real.rows[0].provider_code}) is connected, so the demo register can't be turned on`);
  }
  const existing = await demoConnection(tx, organizationId, true);
  if (!existing) {
    if (!enabled) return { enabled: false, enabledAt: null };
    await tx.query(
      `insert into togiva.pos_connections (organization_id, provider_code, environment, merchant_external_id, display_name, status, connected_by, connected_at)
       values ($1, $2, 'sandbox', $3, 'Demo register', 'active', $4, now())`,
      [organizationId, PROVIDER, `demo-${organizationId}`, actor.userId]);
  } else if ((existing.status === "active") !== enabled) {
    await tx.query(
      `update togiva.pos_connections set status = $2, connected_by = case when $2 = 'active' then $3::uuid else connected_by end,
              connected_at = case when $2 = 'active' then now() else connected_at end where id = $1`,
      [existing.id, enabled ? "active" : "revoked", actor.userId]);
  } else {
    return getDemoRegister(tx, organizationId);
  }
  await tx.query("select togiva.write_audit($1::uuid, $2, 'organization', $1::text, '{}'::jsonb, null)",
    [organizationId, enabled ? "pos.demo_register.enabled" : "pos.demo_register.disabled"]);
  return getDemoRegister(tx, organizationId);
}

/** The provider a cashier at this store links orders against. */
export async function getLocationRegister(tx: Queryable, organizationId: string, locationId: string): Promise<LocationRegister> {
  const demo = await demoConnection(tx, organizationId);
  if (demo?.status === "active") return { provider: PROVIDER, demo: true };
  const r = await tx.query<{ provider_code: string }>(
    `select c.provider_code from togiva.pos_connections c
       left join togiva.pos_location_mappings m on m.pos_connection_id = c.id and m.location_id = $2 and m.status = 'active'
      where c.organization_id = $1 and c.status = 'active' and c.provider_code <> all($3)
      order by (m.id is not null) desc, c.connected_at desc nulls last limit 1`,
    [organizationId, locationId, NOT_REAL]);
  return { provider: r.rows[0]?.provider_code ?? null, demo: false };
}

const saleSelect = `
  select t.id, t.external_order_id, t.currency, t.subtotal_minor, t.discount_minor, t.tax_minor, t.total_minor, t.refunded_minor, t.status, t.purchased_at,
         a.status as link_status, p.first_name, right(oc.membership_number, 4) as last4, e.points,
         coalesce((select json_agg(json_build_object('name', i.name, 'quantity', i.quantity, 'unitPriceMinor', i.unit_price_minor, 'totalMinor', i.total_minor)
                                   order by i.external_line_id::int)
                     from togiva.pos_transaction_items i where i.pos_transaction_id = t.id), '[]'::json) as items
    from togiva.pos_transactions t
    left join lateral (
      select a.status, a.organization_customer_id from togiva.customer_transaction_associations a
       where a.organization_id = t.organization_id and a.provider_code = t.provider_code
         and (a.pos_transaction_id = t.id or (a.pos_transaction_id is null and a.external_order_id = t.external_order_id))
       order by (a.status = 'confirmed') desc, a.created_at desc limit 1) a on true
    left join togiva.organization_customers oc on oc.id = a.organization_customer_id
    left join togiva.customer_profiles p on p.id = oc.customer_profile_id
    left join lateral (
      select sum(l.points)::bigint as points from togiva.loyalty_ledger l
       where l.organization_id = t.organization_id and l.source_type = 'pos_transaction' and l.source_id = t.id::text) e on true`;

interface SaleRow {
  id: string; external_order_id: string; currency: string; subtotal_minor: string; discount_minor: string; tax_minor: string; total_minor: string;
  refunded_minor: string; status: DemoSale["status"]; purchased_at: Date; link_status: string | null; first_name: string | null; last4: string | null;
  points: string | null; items: { name: string; quantity: string | number; unitPriceMinor: string | number; totalMinor: string | number }[];
}

const LINK: Record<string, DemoSale["link"]> = {
  pending_pos_confirmation: "waiting", confirmed: "earned", needs_review: "needs_review", rejected: "not_counted", cancelled: "not_counted",
};

function toSale(r: SaleRow): DemoSale {
  const n = Number;
  return {
    id: r.id, orderNumber: r.external_order_id, currency: r.currency,
    items: r.items.map((i) => ({ name: i.name, quantity: n(i.quantity), unitPriceMinor: n(i.unitPriceMinor), totalMinor: n(i.totalMinor) })),
    subtotalMinor: n(r.subtotal_minor), discountMinor: n(r.discount_minor), taxMinor: n(r.tax_minor), totalMinor: n(r.total_minor),
    refundedMinor: n(r.refunded_minor), status: r.status, purchasedAt: r.purchased_at.toISOString(),
    member: r.last4 ? { firstName: r.first_name, membershipNumberLast4: r.last4 } : null,
    link: r.link_status ? (LINK[r.link_status] ?? "not_counted") : null,
    points: r.link_status === "confirmed" ? n(r.points ?? 0) : null,
  };
}

async function loadSale(tx: Queryable, organizationId: string, locationId: string, saleId: string): Promise<DemoSale | null> {
  const r = await tx.query<SaleRow>(`${saleSelect} where t.id = $1 and t.organization_id = $2 and t.location_id = $3 and t.provider_code = '${PROVIDER}'`,
    [saleId, organizationId, locationId]);
  return r.rows[0] ? toSale(r.rows[0]) : null;
}

export async function listDemoSales(tx: Queryable, organizationId: string, locationId: string): Promise<{ items: DemoSale[] }> {
  const r = await tx.query<SaleRow>(
    `${saleSelect} where t.organization_id = $1 and t.location_id = $2 and t.provider_code = '${PROVIDER}' order by t.purchased_at desc, t.id desc limit 25`,
    [organizationId, locationId]);
  return { items: r.rows.map(toSale) };
}

async function requireOn(tx: Queryable, organizationId: string, lock: boolean): Promise<DemoConnection> {
  const c = await demoConnection(tx, organizationId, lock);
  if (c?.status !== "active") throw new AppError("conflict", "The demo register is turned off for this organization");
  return c;
}

/** Nudges links already waiting on this order number so they confirm on the next job run instead of after backoff. */
async function wakeWaitingLinks(tx: Queryable, organizationId: string, orderNumber: string): Promise<void> {
  await tx.query(
    `update togiva.background_jobs j set run_at = now()
       from togiva.customer_transaction_associations a
      where a.organization_id = $1 and a.provider_code = $2 and a.external_order_id = $3 and a.status = 'pending_pos_confirmation'
        and j.job_type = 'connection_association.reconcile' and j.idempotency_key = 'assoc:' || a.id and j.status in ('pending', 'failed')`,
    [organizationId, PROVIDER, orderNumber]);
}

export async function createDemoSale(
  tx: Queryable, actor: { userId: string }, organizationId: string, locationId: string, input: CreateDemoSaleRequest,
): Promise<DemoSale> {
  const conn = await requireOn(tx, organizationId, true); // the lock also serializes order numbers
  const externalId = `demo-${input.idempotencyKey}`;
  const dup = await tx.query<{ id: string; location_id: string }>(
    "select id, location_id from togiva.pos_transactions where organization_id = $1 and provider_code = $2 and external_transaction_id = $3",
    [organizationId, PROVIDER, externalId]);
  if (dup.rows[0]) {
    if (dup.rows[0].location_id !== locationId) throw new AppError("idempotency_conflict", "That key was used for a sale at another store");
    return (await loadSale(tx, organizationId, locationId, dup.rows[0].id))!;
  }
  const loc = await tx.query("select 1 from togiva.locations where id = $1 and organization_id = $2", [locationId, organizationId]);
  if (!loc.rowCount) throw new AppError("not_found", "Store not found");

  const lines = input.items.map((i, idx) => ({ ...i, line: String(idx + 1), total: i.quantity * i.unitPriceMinor }));
  const subtotal = lines.reduce((s, l) => s + l.total, 0);
  if (input.discountMinor > subtotal) throw new AppError("validation_failed", "The discount is more than the order");
  const total = subtotal - input.discountMinor + input.taxMinor;

  const cur = await tx.query<{ currency: string }>(
    `select coalesce((select currency from togiva.loyalty_programs where organization_id = $1 and status = 'active' limit 1),
                     (select default_currency from togiva.organizations where id = $1)) as currency`, [organizationId]);
  // Order numbers count up across the organization so one number never means two sales.
  const next = await tx.query<{ n: string }>(
    `select coalesce(max(external_order_id::bigint), 1000) + 1 as n from togiva.pos_transactions
      where organization_id = $1 and provider_code = $2 and external_order_id ~ '^[0-9]{1,15}$'`, [organizationId, PROVIDER]);
  const orderNumber = String(next.rows[0]!.n);

  const t = await tx.query<{ id: string }>(
    `insert into togiva.pos_transactions (organization_id, location_id, pos_connection_id, provider_code, external_transaction_id, external_order_id,
       currency, subtotal_minor, discount_minor, tax_minor, total_minor, status, purchased_at, provider_updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'paid', now(), now()) returning id`,
    [organizationId, locationId, conn.id, PROVIDER, externalId, orderNumber, cur.rows[0]!.currency, subtotal, input.discountMinor, input.taxMinor, total]);
  const saleId = t.rows[0]!.id;
  for (const l of lines) {
    await tx.query(
      `insert into togiva.pos_transaction_items (organization_id, pos_transaction_id, external_line_id, external_product_ref, name, category, quantity, unit_price_minor, total_minor)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [organizationId, saleId, l.line, l.productRef ?? null, l.name, l.category ?? null, l.quantity, l.unitPriceMinor, l.total]);
  }
  await tx.query("update togiva.pos_connections set last_sync_at = now() where id = $1", [conn.id]);
  await tx.query("select togiva.write_audit($1, 'pos.demo_sale.created', 'pos_transaction', $2, $3::jsonb, $4)",
    [organizationId, saleId, JSON.stringify({ orderNumber, totalMinor: total, by: actor.userId }), locationId]);
  await wakeWaitingLinks(tx, organizationId, orderNumber);
  return (await loadSale(tx, organizationId, locationId, saleId))!;
}

export async function refundDemoSale(tx: Queryable, actor: { userId: string }, organizationId: string, locationId: string, saleId: string): Promise<DemoSale> {
  const r = await tx.query<{ status: string }>(
    "select status from togiva.pos_transactions where id = $1 and organization_id = $2 and location_id = $3 and provider_code = $4 for update",
    [saleId, organizationId, locationId, PROVIDER]);
  const row = r.rows[0];
  if (!row) throw new AppError("not_found", "Sale not found");
  if (row.status !== "paid" && row.status !== "partially_refunded") throw new AppError("conflict", "This sale was already refunded");
  // The pos_transactions trigger queues the loyalty reversal for a member who earned on it.
  await tx.query(
    "update togiva.pos_transactions set status = 'refunded', refunded_minor = total_minor, provider_updated_at = now() where id = $1",
    [saleId]);
  await tx.query("select togiva.write_audit($1, 'pos.demo_sale.refunded', 'pos_transaction', $2, $3::jsonb, $4)",
    [organizationId, saleId, JSON.stringify({ by: actor.userId }), locationId]);
  return (await loadSale(tx, organizationId, locationId, saleId))!;
}
