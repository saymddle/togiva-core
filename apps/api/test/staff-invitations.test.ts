import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Me, MyStaffInvitation, MyStaffInvitations, StaffDirectory, StaffInvitation } from "@togiva/shared-types";
import { listMyInvitations } from "../src/modules/staff/service.js";
import { createHarness, type Harness } from "./harness.js";

let h: Harness;
const s = {} as Record<"org" | "other" | "l1" | "l2" | "admin" | "analyst" | "gm" | "cashier" | "gm2", string>;
const emailOf = (id: string) => `${id}@example.test`;
const orgPath = () => `/v1/organizations/${s.org}`;
const storePath = (loc = s.l1) => `${orgPath()}/locations/${loc}`;

beforeAll(async () => {
  h = await createHarness();
  s.org = await h.fixtures.organization({ slug: "staff-invites-org" });
  s.other = await h.fixtures.organization({ slug: "staff-invites-other" });
  s.l1 = await h.fixtures.location(s.org, { name: "Store One" });
  s.l2 = await h.fixtures.location(s.org, { name: "Store Two" });
  const mk = async (email?: string) => h.fixtures.user(email ? { email } : {});
  s.admin = await mk();
  await h.fixtures.orgMember(s.org, s.admin, "corporate_admin");
  s.analyst = await mk();
  await h.fixtures.orgMember(s.org, s.analyst, "corporate_analyst");
  s.gm = await mk();
  await h.fixtures.locationStaff(s.org, s.l1, s.gm, "general_manager");
  s.gm2 = await mk();
  await h.fixtures.locationStaff(s.org, s.l2, s.gm2, "general_manager");
  s.cashier = await mk();
  await h.fixtures.locationStaff(s.org, s.l1, s.cashier, "store_employee");
});
afterAll(async () => h?.close());

/** A person who has never signed in: their id decides the email the test token carries. */
const newcomer = () => randomUUID();

describe("staff invitations", () => {
  it("lets a store manager invite to their own store only, and only store roles", async () => {
    const who = newcomer();
    const r = await h.call(s.gm, "POST", `${storePath()}/staff-invitations`, { email: emailOf(who).toUpperCase(), roleKey: "store_employee" });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    const inv = StaffInvitation.parse(r.body);
    expect(inv).toMatchObject({ email: emailOf(who), roleKey: "store_employee", locationId: s.l1, locationName: "Store One", status: "pending" });
    expect(new Date(inv.expiresAt).getTime() - Date.now()).toBeGreaterThan(13 * 86400_000);

    // Not at another store, not through the corporate route, not corporate roles, not as a cashier or analyst.
    expect((await h.call(s.gm, "POST", `${storePath(s.l2)}/staff-invitations`, { email: emailOf(newcomer()), roleKey: "store_employee" })).status).toBe(403);
    expect((await h.call(s.gm, "POST", `${orgPath()}/staff-invitations`, { email: emailOf(newcomer()), roleKey: "store_employee", locationId: s.l1 })).status).toBe(403);
    expect((await h.call(s.gm, "POST", `${storePath()}/staff-invitations`, { email: emailOf(newcomer()), roleKey: "corporate_admin" })).status).toBe(400);
    expect((await h.call(s.cashier, "POST", `${storePath()}/staff-invitations`, { email: emailOf(newcomer()), roleKey: "store_employee" })).status).toBe(403);
    expect((await h.call(s.analyst, "POST", `${orgPath()}/staff-invitations`, { email: emailOf(newcomer()), roleKey: "corporate_analyst" })).status).toBe(403);

    // The store's list shows it; the other store's doesn't.
    const dir = StaffDirectory.parse((await h.call(s.gm, "GET", `${storePath()}/staff`)).body);
    expect(dir.invitations.map((i) => i.id)).toContain(inv.id);
    expect(dir.members.map((m) => m.userId).sort()).toEqual([s.gm, s.cashier].sort());
    expect(StaffDirectory.parse((await h.call(s.gm2, "GET", `${storePath(s.l2)}/staff`)).body).invitations).toEqual([]);
    expect((await h.call(s.cashier, "GET", `${storePath()}/staff`)).status).toBe(403);
  });

  it("validates corporate invitations and refuses people who already have the role", async () => {
    expect((await h.call(s.admin, "POST", `${orgPath()}/staff-invitations`, { email: emailOf(newcomer()), roleKey: "store_employee" })).status).toBe(400);
    expect((await h.call(s.admin, "POST", `${orgPath()}/staff-invitations`, { email: emailOf(newcomer()), roleKey: "corporate_analyst", locationId: s.l1 })).status).toBe(400);
    const otherStore = await h.fixtures.location(s.other, { name: "Elsewhere" });
    expect((await h.call(s.admin, "POST", `${orgPath()}/staff-invitations`, { email: emailOf(newcomer()), roleKey: "store_employee", locationId: otherStore })).status).toBe(400);
    expect((await h.call(s.admin, "POST", `${orgPath()}/staff-invitations`, { email: "not-an-email", roleKey: "corporate_analyst" })).status).toBe(400);
    const cashierEmail = (await h.admin.query<{ email: string }>("select email from togiva.user_profiles where id = $1", [s.cashier])).rows[0]!.email;
    expect((await h.call(s.gm, "POST", `${storePath()}/staff-invitations`, { email: cashierEmail, roleKey: "store_employee" })).status).toBe(409);
    // ...but the same person can be invited to another role.
    expect((await h.call(s.gm, "POST", `${storePath()}/staff-invitations`, { email: cashierEmail, roleKey: "general_manager" })).status).toBe(201);
  });

  it("re-inviting replaces the pending invitation; cancelled ones can't be accepted", async () => {
    const who = newcomer();
    const a = StaffInvitation.parse((await h.call(s.admin, "POST", `${orgPath()}/staff-invitations`, { email: emailOf(who), roleKey: "corporate_analyst" })).body);
    const b = StaffInvitation.parse((await h.call(s.admin, "POST", `${orgPath()}/staff-invitations`, { email: emailOf(who), roleKey: "corporate_analyst" })).body);
    expect(b.id).not.toBe(a.id);
    const pending = StaffDirectory.parse((await h.call(s.admin, "GET", `${orgPath()}/staff`)).body).invitations.filter((i) => i.email === emailOf(who));
    expect(pending.map((i) => i.id)).toEqual([b.id]);

    const revoked = await h.call(s.admin, "POST", `${orgPath()}/staff-invitations/${b.id}/revoke`);
    expect(revoked.status).toBe(200);
    expect(StaffInvitation.parse(revoked.body).status).toBe("revoked");
    expect((await h.call(s.admin, "POST", `${orgPath()}/staff-invitations/${b.id}/revoke`)).status).toBe(409);
    expect(MyStaffInvitations.parse((await h.call(who, "GET", "/v1/me/staff-invitations")).body).invitations).toEqual([]);
    expect((await h.call(who, "POST", `/v1/me/staff-invitations/${b.id}/accept`)).status).toBe(409);
  });

  it("a store manager can cancel their store's invitations but not another store's", async () => {
    const mine = StaffInvitation.parse((await h.call(s.gm, "POST", `${storePath()}/staff-invitations`, { email: emailOf(newcomer()), roleKey: "store_employee" })).body);
    const theirs = StaffInvitation.parse((await h.call(s.gm2, "POST", `${storePath(s.l2)}/staff-invitations`, { email: emailOf(newcomer()), roleKey: "store_employee" })).body);
    expect((await h.call(s.gm, "POST", `${storePath()}/staff-invitations/${theirs.id}/revoke`)).status).toBe(404);
    expect((await h.call(s.gm, "POST", `${storePath(s.l2)}/staff-invitations/${theirs.id}/revoke`)).status).toBe(403);
    expect((await h.call(s.gm, "POST", `${storePath()}/staff-invitations/${mine.id}/revoke`)).status).toBe(200);
  });

  it("the invited person sees and accepts it with their confirmed email and gets store access", async () => {
    const who = newcomer();
    const inv = StaffInvitation.parse((await h.call(s.gm, "POST", `${storePath()}/staff-invitations`, { email: emailOf(who), roleKey: "store_employee" })).body);
    // Someone else can't see or take it.
    const stranger = newcomer();
    expect(MyStaffInvitations.parse((await h.call(stranger, "GET", "/v1/me/staff-invitations")).body).invitations).toEqual([]);
    expect((await h.call(stranger, "POST", `/v1/me/staff-invitations/${inv.id}/accept`)).status).toBe(404);

    const mine = MyStaffInvitations.parse((await h.call(who, "GET", "/v1/me/staff-invitations")).body);
    expect(mine.emailVerified).toBe(true);
    expect(mine.invitations).toEqual([expect.objectContaining({ id: inv.id, organizationId: s.org, roleKey: "store_employee", locationName: "Store One" })]);
    const accepted = await h.call(who, "POST", `/v1/me/staff-invitations/${inv.id}/accept`);
    expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
    MyStaffInvitation.parse(accepted.body);
    expect((await h.call(who, "POST", `/v1/me/staff-invitations/${inv.id}/accept`)).status).toBe(409);

    const me = Me.parse((await h.call(who, "GET", "/v1/me")).body);
    const m = me.staffMemberships.find((x) => x.organization.id === s.org)!;
    expect(m.roles).toEqual([expect.objectContaining({ roleKey: "store_employee", scope: "location", scopeId: s.l1 })]);
    expect(m.locations.find((l) => l.locationId === s.l1)?.permissions).toContain("customer.identify");
    expect(m.locations.find((l) => l.locationId === s.l2)).toBeUndefined();
    expect(StaffDirectory.parse((await h.call(s.gm, "GET", `${storePath()}/staff`)).body).members.map((x) => x.userId)).toContain(who);

    const audit = await h.admin.query<{ action: string }>(
      "select action from togiva.audit_logs where target_id = $1 order by id", [inv.id]);
    expect(audit.rows.map((r) => r.action)).toEqual(["staff.invitation.created", "staff.invitation.accepted"]);
  });

  it("a corporate invitation gives organization-wide access, including to an existing store employee", async () => {
    const who = newcomer();
    // First a store role, then promoted to corporate analyst.
    const a = StaffInvitation.parse((await h.call(s.admin, "POST", `${orgPath()}/staff-invitations`, { email: emailOf(who), roleKey: "store_employee", locationId: s.l2 })).body);
    expect((await h.call(who, "POST", `/v1/me/staff-invitations/${a.id}/accept`)).status).toBe(200);
    const b = StaffInvitation.parse((await h.call(s.admin, "POST", `${orgPath()}/staff-invitations`, { email: emailOf(who), roleKey: "corporate_analyst" })).body);
    expect((await h.call(who, "POST", `/v1/me/staff-invitations/${b.id}/accept`)).status).toBe(200);
    const m = Me.parse((await h.call(who, "GET", "/v1/me")).body).staffMemberships.find((x) => x.organization.id === s.org)!;
    expect(m.organizationPermissions).toContain("analytics.network.read");
    expect(m.roles.map((r) => r.roleKey).sort()).toEqual(["corporate_analyst", "store_employee"]);

    const dir = StaffDirectory.parse((await h.call(s.admin, "GET", `${orgPath()}/staff`)).body);
    expect(dir.members.find((x) => x.userId === who)?.assignments).toEqual([
      { roleKey: "corporate_analyst", roleName: "Corporate Analyst", scope: "organization", locationId: null, locationName: null },
      { roleKey: "store_employee", roleName: "Store Employee", scope: "location", locationId: s.l2, locationName: "Store Two" },
    ]);
  });

  it("expired invitations can't be accepted", async () => {
    const who = newcomer();
    const inv = StaffInvitation.parse((await h.call(s.gm, "POST", `${storePath()}/staff-invitations`, { email: emailOf(who), roleKey: "store_employee" })).body);
    await h.admin.query("update togiva.staff_invitations set expires_at = now() - interval '1 minute' where id = $1", [inv.id]);
    expect(MyStaffInvitations.parse((await h.call(who, "GET", "/v1/me/staff-invitations")).body).invitations).toEqual([]);
    const r = await h.call(who, "POST", `/v1/me/staff-invitations/${inv.id}/accept`);
    expect(r.status).toBe(409);
    expect(r.body.error.message).toMatch(/expired/);
  });

  it("shows nothing to an unconfirmed email", async () => {
    const who = newcomer();
    await h.call(s.gm, "POST", `${storePath()}/staff-invitations`, { email: emailOf(who), roleKey: "store_employee" });
    await h.admin.query("insert into togiva.user_profiles (id, email) values ($1, $2)", [who, emailOf(who)]);
    const r = await h.db.asService({ userId: who, requestId: randomUUID() }, (tx) => listMyInvitations(tx, { userId: who }));
    expect(r).toEqual({ emailVerified: false, invitations: [] });
  });

  it("removes people from a store or from the organization, with guard rails", async () => {
    const who = newcomer();
    const inv = StaffInvitation.parse((await h.call(s.gm, "POST", `${storePath()}/staff-invitations`, { email: emailOf(who), roleKey: "store_employee" })).body);
    await h.call(who, "POST", `/v1/me/staff-invitations/${inv.id}/accept`);

    expect((await h.call(s.gm, "POST", `${storePath()}/staff/${s.gm}/remove`)).status).toBe(409);
    expect((await h.call(s.gm2, "POST", `${storePath(s.l2)}/staff/${who}/remove`)).status).toBe(404);
    expect((await h.call(s.cashier, "POST", `${storePath()}/staff/${who}/remove`)).status).toBe(403);
    expect((await h.call(s.gm, "POST", `${storePath()}/staff/${who}/remove`)).status).toBe(204);
    expect(Me.parse((await h.call(who, "GET", "/v1/me")).body).staffMemberships).toEqual([]);
    expect(StaffDirectory.parse((await h.call(s.admin, "GET", `${orgPath()}/staff`)).body).members.map((m) => m.userId)).not.toContain(who);

    // Corporate removal takes every role; never yourself, never the last admin.
    expect((await h.call(s.admin, "POST", `${orgPath()}/staff/${s.admin}/remove`)).status).toBe(409);
    expect((await h.call(s.admin, "POST", `${orgPath()}/staff/${s.cashier}/remove`)).status).toBe(204);
    expect(Me.parse((await h.call(s.cashier, "GET", "/v1/me")).body).staffMemberships).toEqual([]);
    expect((await h.call(s.admin, "POST", `${orgPath()}/staff/${s.cashier}/remove`)).status).toBe(404);

    const admin2 = newcomer();
    const i2 = StaffInvitation.parse((await h.call(s.admin, "POST", `${orgPath()}/staff-invitations`, { email: emailOf(admin2), roleKey: "corporate_admin" })).body);
    await h.call(admin2, "POST", `/v1/me/staff-invitations/${i2.id}/accept`);
    expect((await h.call(admin2, "POST", `${orgPath()}/staff/${s.admin}/remove`)).status).toBe(204);
    expect((await h.call(s.analyst, "POST", `${orgPath()}/staff/${admin2}/remove`)).status).toBe(403);
  });
});
