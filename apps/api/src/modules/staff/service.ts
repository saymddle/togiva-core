import { createHash, randomBytes } from "node:crypto";
import type { Queryable } from "@togiva/database";
import {
  CORPORATE_ROLES, STORE_ROLES,
  type CreateStaffInvitationRequest, type InvitableRoleKey, type MyStaffInvitation, type MyStaffInvitations,
  type StaffDirectory, type StaffInvitation, type StaffMember,
} from "@togiva/shared-types";
import { AppError } from "../../errors.js";

/*
 * Staff invitations and team management.
 *
 * Runs as the service role: registerRoute has already checked staff.read /
 * staff.manage at the organization or store in the path, and every write
 * below re-checks the finer rule with the same SQL functions row-level
 * security uses (can_grant_location_role: corporate staff.manage may grant
 * any store role; a store's managers only roles marked assignable by
 * location managers, at stores where they hold staff.manage).
 *
 * Invitations are matched on email. TOGIVA sends no email itself yet: the
 * inviter shares the sign-in link, the person signs in or creates an account
 * with that address, confirms it, and accepts. Only a confirmed email can
 * accept, so a forwarded link is useless to anyone else.
 */

const INVITATION_DAYS = 14;
type Actor = { userId: string };
type Role = { id: string; key: string; name: string; scope: string };

const invitationSql = `select i.id, i.email, r.key as "roleKey", r.name as "roleName", i.location_id as "locationId", l.name as "locationName",
    i.status, u.email as "invitedByEmail", to_json(i.created_at) #>> '{}' as "createdAt", to_json(i.expires_at) #>> '{}' as "expiresAt"
  from togiva.staff_invitations i
  join togiva.role_definitions r on r.id = i.role_id
  left join togiva.locations l on l.id = i.location_id
  left join togiva.user_profiles u on u.id = i.invited_by`;

const normalizeEmail = (email: string) => email.trim().toLowerCase();

async function audit(tx: Queryable, organizationId: string, action: string, entityType: string, entityId: string, details: object, locationId: string | null = null) {
  await tx.query("select togiva.write_audit($1::uuid, $2, $3, $4, $5::jsonb, $6::uuid)", [organizationId, action, entityType, entityId, JSON.stringify(details), locationId]);
}

async function roleByKey(tx: Queryable, organizationId: string, key: InvitableRoleKey): Promise<Role> {
  const r = await tx.query<Role>(
    `select id, key, name, scope from togiva.role_definitions where key = $1 and (organization_id is null or organization_id = $2)
      order by organization_id nulls last limit 1`, [key, organizationId]);
  if (!r.rows[0]) throw new AppError("validation_failed", "Unknown role");
  return r.rows[0];
}

async function canGrantAtStore(tx: Queryable, actor: Actor, locationId: string, roleId: string): Promise<boolean> {
  const r = await tx.query<{ ok: boolean }>("select togiva.can_grant_location_role($1, $2, $3) as ok", [locationId, roleId, actor.userId]);
  return r.rows[0]?.ok === true;
}

async function hasOrgPermission(tx: Queryable, actor: Actor, organizationId: string, permission: string): Promise<boolean> {
  const r = await tx.query<{ ok: boolean }>("select togiva.has_org_permission($1, $2, $3) as ok", [organizationId, permission, actor.userId]);
  return r.rows[0]?.ok === true;
}

/** Pending invitations past their date become expired the next time anyone looks. */
async function expireStale(tx: Queryable, where: { organizationId?: string; email?: string }) {
  await tx.query(
    `update togiva.staff_invitations set status = 'expired'
      where status = 'pending' and expires_at <= now()
        and ($1::uuid is null or organization_id = $1) and ($2::text is null or lower(email) = $2)`,
    [where.organizationId ?? null, where.email ?? null]);
}

async function getInvitation(tx: Queryable, id: string): Promise<StaffInvitation> {
  const r = await tx.query<StaffInvitation>(`${invitationSql} where i.id = $1`, [id]);
  return r.rows[0]!;
}

// ---------------------------------------------------------------------------
// Inviting
// ---------------------------------------------------------------------------

export async function createInvitation(
  tx: Queryable, actor: Actor, organizationId: string, input: CreateStaffInvitationRequest,
): Promise<StaffInvitation> {
  const email = normalizeEmail(input.email);
  const role = await roleByKey(tx, organizationId, input.roleKey);
  const corporate = CORPORATE_ROLES.includes(input.roleKey);
  let locationId: string | null = null;

  if (corporate) {
    if (input.locationId) throw new AppError("validation_failed", "Corporate roles cover every store; leave the store out");
    if (!(await hasOrgPermission(tx, actor, organizationId, "staff.manage"))) throw new AppError("forbidden", "Only corporate can invite corporate staff");
  } else {
    if (!input.locationId) throw new AppError("validation_failed", "Choose the store this person will work at");
    const loc = await tx.query("select 1 from togiva.locations where id = $1 and organization_id = $2", [input.locationId, organizationId]);
    if (!loc.rows[0]) throw new AppError("validation_failed", "That store isn't part of this organization");
    if (!(await canGrantAtStore(tx, actor, input.locationId, role.id))) throw new AppError("forbidden", `You can't add a ${role.name} at this store`);
    locationId = input.locationId;
  }

  // Already has exactly this access?
  const existing = await tx.query(
    corporate
      ? `select 1 from togiva.organization_memberships m join togiva.user_profiles u on u.id = m.user_id
          where m.organization_id = $1 and lower(u.email) = $2 and m.status = 'active' and m.role_id = $3`
      : `select 1 from togiva.location_memberships m join togiva.user_profiles u on u.id = m.user_id
          join togiva.organization_memberships om on om.organization_id = m.organization_id and om.user_id = m.user_id and om.status = 'active'
          where m.organization_id = $1 and lower(u.email) = $2 and m.status = 'active' and m.role_id = $3 and m.location_id = $4`,
    corporate ? [organizationId, email, role.id] : [organizationId, email, role.id, locationId]);
  if (existing.rows[0]) throw new AppError("conflict", `${email} is already a ${role.name}${corporate ? "" : " at this store"}`);

  // Re-inviting replaces the earlier pending invitation (fresh 14 days).
  await tx.query(
    `update togiva.staff_invitations set status = 'revoked'
      where organization_id = $1 and lower(email) = $2 and role_id = $3 and location_id is not distinct from $4 and status = 'pending'`,
    [organizationId, email, role.id, locationId]);

  // token_hash is required by the table; acceptance is by confirmed email,
  // so the token itself is never handed out.
  const tokenHash = createHash("sha256").update(randomBytes(32)).digest();
  const ins = await tx.query<{ id: string }>(
    `insert into togiva.staff_invitations (organization_id, email, role_id, location_id, token_hash, invited_by, expires_at)
     values ($1, $2, $3, $4, $5, $6, now() + make_interval(days => $7)) returning id`,
    [organizationId, email, role.id, locationId, tokenHash, actor.userId, INVITATION_DAYS]);
  const id = ins.rows[0]!.id;
  await audit(tx, organizationId, "staff.invitation.created", "staff_invitation", id, { email, role: role.key }, locationId);
  return getInvitation(tx, id);
}

export async function revokeInvitation(
  tx: Queryable, actor: Actor, organizationId: string, invitationId: string, storeId?: string,
): Promise<StaffInvitation> {
  await expireStale(tx, { organizationId });
  const r = await tx.query<{ status: string; location_id: string | null; role_id: string }>(
    "select status, location_id, role_id from togiva.staff_invitations where id = $1 and organization_id = $2 for update",
    [invitationId, organizationId]);
  const inv = r.rows[0];
  if (!inv || (storeId && inv.location_id !== storeId)) throw new AppError("not_found", "Invitation not found");
  if (storeId && !(await canGrantAtStore(tx, actor, storeId, inv.role_id))) throw new AppError("forbidden", "You can't cancel this invitation");
  if (inv.status !== "pending") throw new AppError("conflict", `This invitation is already ${inv.status}`);
  await tx.query("update togiva.staff_invitations set status = 'revoked' where id = $1", [invitationId]);
  await audit(tx, organizationId, "staff.invitation.revoked", "staff_invitation", invitationId, {}, inv.location_id);
  return getInvitation(tx, invitationId);
}

// ---------------------------------------------------------------------------
// Directory
// ---------------------------------------------------------------------------

export async function listStaff(tx: Queryable, organizationId: string, storeId?: string): Promise<StaffDirectory> {
  await expireStale(tx, { organizationId });
  const members = await tx.query<StaffMember>(
    `select u.id as "userId", u.email, u.first_name as "firstName", u.last_name as "lastName",
            to_json(m.created_at) #>> '{}' as since,
            coalesce((select json_agg(json_build_object('roleKey', a.key, 'roleName', a.name, 'scope', a.scope,
                                                        'locationId', a.location_id, 'locationName', a.place)
                                      order by a.sort, a.place)
               from (
                 select r.key, r.name, 'organization' as scope, null::uuid as location_id, null::text as place, 0 as sort
                   from togiva.role_definitions r where r.id = m.role_id and $2::uuid is null
                 union all
                 select r.key, r.name, 'region', null, rg.name, 1
                   from togiva.region_memberships rm join togiva.role_definitions r on r.id = rm.role_id
                   join togiva.regions rg on rg.id = rm.region_id
                  where rm.user_id = u.id and rm.organization_id = m.organization_id and rm.status = 'active' and $2::uuid is null
                 union all
                 select r.key, r.name, 'location', l.id, l.name, 2
                   from togiva.location_memberships lm join togiva.role_definitions r on r.id = lm.role_id
                   join togiva.locations l on l.id = lm.location_id
                  where lm.user_id = u.id and lm.organization_id = m.organization_id and lm.status = 'active'
                    and ($2::uuid is null or lm.location_id = $2)
               ) a), '[]'::json) as assignments
       from togiva.organization_memberships m
       join togiva.user_profiles u on u.id = m.user_id
      where m.organization_id = $1 and m.status = 'active'
        and ($2::uuid is null or exists (select 1 from togiva.location_memberships lm
              where lm.user_id = m.user_id and lm.location_id = $2 and lm.status = 'active'))
      order by lower(u.email)`,
    [organizationId, storeId ?? null]);
  const invitations = await tx.query<StaffInvitation>(
    `${invitationSql} where i.organization_id = $1 and i.status = 'pending' and ($2::uuid is null or i.location_id = $2)
      order by i.created_at desc`,
    [organizationId, storeId ?? null]);
  return { members: members.rows, invitations: invitations.rows };
}

// ---------------------------------------------------------------------------
// Removing
// ---------------------------------------------------------------------------

export async function removeMember(tx: Queryable, actor: Actor, organizationId: string, userId: string): Promise<void> {
  if (userId === actor.userId) throw new AppError("conflict", "You can't remove yourself");
  const m = await tx.query<{ role_key: string | null }>(
    `select r.key as role_key from togiva.organization_memberships m left join togiva.role_definitions r on r.id = m.role_id
      where m.organization_id = $1 and m.user_id = $2 and m.status = 'active' for update of m`,
    [organizationId, userId]);
  if (!m.rows[0]) throw new AppError("not_found", "This person isn't on the staff");
  if (m.rows[0].role_key === "corporate_admin") {
    const others = await tx.query<{ n: number }>(
      `select count(*)::int as n from togiva.organization_memberships m join togiva.role_definitions r on r.id = m.role_id
        where m.organization_id = $1 and m.user_id <> $2 and m.status = 'active' and r.key = 'corporate_admin'`,
      [organizationId, userId]);
    if ((others.rows[0]?.n ?? 0) === 0) throw new AppError("conflict", "Add another corporate administrator before removing the last one");
  }
  await tx.query(
    "update togiva.organization_memberships set status = 'revoked', revoked_at = now() where organization_id = $1 and user_id = $2",
    [organizationId, userId]);
  await tx.query(
    "update togiva.location_memberships set status = 'revoked', revoked_at = now() where organization_id = $1 and user_id = $2 and status = 'active'",
    [organizationId, userId]);
  await tx.query(
    "update togiva.region_memberships set status = 'revoked', revoked_at = now() where organization_id = $1 and user_id = $2 and status = 'active'",
    [organizationId, userId]);
  await audit(tx, organizationId, "staff.removed", "user", userId, {});
}

export async function removeStoreMember(tx: Queryable, actor: Actor, organizationId: string, locationId: string, userId: string): Promise<void> {
  if (userId === actor.userId) throw new AppError("conflict", "You can't remove yourself");
  const roles = await tx.query<{ id: string; role_id: string }>(
    `select id, role_id from togiva.location_memberships
      where organization_id = $1 and location_id = $2 and user_id = $3 and status = 'active' for update`,
    [organizationId, locationId, userId]);
  if (!roles.rows.length) throw new AppError("not_found", "This person isn't on this store's team");
  for (const r of roles.rows)
    if (!(await canGrantAtStore(tx, actor, locationId, r.role_id))) throw new AppError("forbidden", "You can't remove this person from the store");
  await tx.query(
    "update togiva.location_memberships set status = 'revoked', revoked_at = now() where id = any($1)",
    [roles.rows.map((r) => r.id)]);
  // Someone left with no role anywhere in the organization loses their staff membership too.
  await tx.query(
    `update togiva.organization_memberships m set status = 'revoked', revoked_at = now()
      where m.organization_id = $1 and m.user_id = $2 and m.status = 'active' and m.role_id is null
        and not exists (select 1 from togiva.location_memberships lm where lm.organization_id = $1 and lm.user_id = $2 and lm.status = 'active')
        and not exists (select 1 from togiva.region_memberships rm where rm.organization_id = $1 and rm.user_id = $2 and rm.status = 'active')`,
    [organizationId, userId]);
  await audit(tx, organizationId, "staff.removed_from_store", "user", userId, {}, locationId);
}

// ---------------------------------------------------------------------------
// The invited person
// ---------------------------------------------------------------------------

const myInvitationSql = `select i.id, i.organization_id as "organizationId", o.name as "organizationName", r.key as "roleKey", r.name as "roleName",
    i.location_id as "locationId", l.name as "locationName", to_json(i.expires_at) #>> '{}' as "expiresAt"
  from togiva.staff_invitations i
  join togiva.organizations o on o.id = i.organization_id and o.status in ('onboarding', 'active')
  join togiva.role_definitions r on r.id = i.role_id
  left join togiva.locations l on l.id = i.location_id`;

async function myProfile(tx: Queryable, userId: string) {
  const r = await tx.query<{ email: string; verified: boolean }>(
    "select email, email_verified_at is not null as verified from togiva.user_profiles where id = $1", [userId]);
  if (!r.rows[0]) throw new AppError("not_found", "Account not found");
  return { email: normalizeEmail(r.rows[0].email), verified: r.rows[0].verified };
}

export async function listMyInvitations(tx: Queryable, actor: Actor): Promise<MyStaffInvitations> {
  const me = await myProfile(tx, actor.userId);
  // Nothing is shown for an unconfirmed address: anyone can type any email at sign-up.
  if (!me.verified) return { emailVerified: false, invitations: [] };
  await expireStale(tx, { email: me.email });
  const r = await tx.query<MyStaffInvitation>(
    `${myInvitationSql} where lower(i.email) = $1 and i.status = 'pending' order by o.name, i.created_at`, [me.email]);
  return { emailVerified: true, invitations: r.rows };
}

export async function acceptInvitation(tx: Queryable, actor: Actor, invitationId: string): Promise<MyStaffInvitation> {
  const me = await myProfile(tx, actor.userId);
  if (!me.verified) throw new AppError("forbidden", "Confirm your email address before accepting an invitation");
  await expireStale(tx, { email: me.email });
  const r = await tx.query<{ organization_id: string; role_id: string; role_key: string; location_id: string | null; status: string; invited_by: string }>(
    `select i.organization_id, i.role_id, r.key as role_key, i.location_id, i.status, i.invited_by
       from togiva.staff_invitations i join togiva.role_definitions r on r.id = i.role_id
      where i.id = $1 and lower(i.email) = $2 for update of i`,
    [invitationId, me.email]);
  const inv = r.rows[0];
  if (!inv) throw new AppError("not_found", "Invitation not found");
  if (inv.status !== "pending") throw new AppError("conflict", inv.status === "expired" ? "This invitation has expired. Ask for a new one." : `This invitation was ${inv.status}`);
  const view = (await tx.query<MyStaffInvitation>(`${myInvitationSql} where i.id = $1`, [invitationId])).rows[0];
  if (!view) throw new AppError("not_found", "Invitation not found");

  const corporate = CORPORATE_ROLES.includes(inv.role_key as InvitableRoleKey);
  const store = STORE_ROLES.includes(inv.role_key as InvitableRoleKey);
  if (!corporate && !store) throw new AppError("conflict", "This invitation can't be accepted here");

  // Organization membership: a corporate invitation sets (or upgrades) the
  // organization role; a store invitation only needs the membership to exist.
  await tx.query(
    `insert into togiva.organization_memberships (organization_id, user_id, role_id, status, invited_by)
     values ($1, $2, $3, 'active', $4)
     on conflict (organization_id, user_id) do update set
       status = 'active', revoked_at = null, invited_by = excluded.invited_by,
       role_id = case when $5 then excluded.role_id
                      when togiva.organization_memberships.status = 'active' then togiva.organization_memberships.role_id
                      else null end`,
    [inv.organization_id, actor.userId, corporate ? inv.role_id : null, inv.invited_by, corporate]);
  if (store) {
    await tx.query(
      `insert into togiva.location_memberships (organization_id, location_id, user_id, role_id, created_by)
       select $1, $2, $3, $4, $5
        where not exists (select 1 from togiva.location_memberships
                           where location_id = $2 and user_id = $3 and role_id = $4 and status = 'active')`,
      [inv.organization_id, inv.location_id, actor.userId, inv.role_id, inv.invited_by]);
  }
  await tx.query(
    "update togiva.staff_invitations set status = 'accepted', accepted_at = now(), accepted_user_id = $2 where id = $1",
    [invitationId, actor.userId]);
  await audit(tx, inv.organization_id, "staff.invitation.accepted", "staff_invitation", invitationId, { role: inv.role_key }, inv.location_id);
  return view;
}
