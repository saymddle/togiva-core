import { z } from "zod";
import { Timestamp, Uuid } from "./common.js";

/**
 * Roles that can be handed out with an invitation today. Corporate roles
 * apply to the whole organization; store roles apply to one location.
 * Regional managers and franchise owners are set up by TOGIVA for now.
 */
export const INVITABLE_ROLES = ["corporate_admin", "corporate_analyst", "general_manager", "store_employee"] as const;
export const InvitableRoleKey = z.enum(INVITABLE_ROLES);
export type InvitableRoleKey = z.infer<typeof InvitableRoleKey>;
export const STORE_ROLES: readonly InvitableRoleKey[] = ["general_manager", "store_employee"];
export const CORPORATE_ROLES: readonly InvitableRoleKey[] = ["corporate_admin", "corporate_analyst"];

export const StaffInvitationStatus = z.enum(["pending", "accepted", "revoked", "expired"]);
export type StaffInvitationStatus = z.infer<typeof StaffInvitationStatus>;

export const StaffInvitation = z.object({
  id: Uuid,
  email: z.string(),
  roleKey: z.string(),
  roleName: z.string(),
  locationId: Uuid.nullable(),
  locationName: z.string().nullable(),
  status: StaffInvitationStatus,
  invitedByEmail: z.string().nullable(),
  createdAt: Timestamp,
  expiresAt: Timestamp,
});
export type StaffInvitation = z.infer<typeof StaffInvitation>;

export const CreateStaffInvitationRequest = z.object({
  email: z.email().max(320),
  roleKey: InvitableRoleKey,
  /** Required for store roles; must be absent for corporate roles. */
  locationId: Uuid.optional(),
});
export type CreateStaffInvitationRequest = z.infer<typeof CreateStaffInvitationRequest>;

/** For a store's team: the request has no location (the path names it) and only store roles. */
export const CreateStoreInvitationRequest = z.object({
  email: z.email().max(320),
  roleKey: z.enum(["general_manager", "store_employee"]),
});
export type CreateStoreInvitationRequest = z.infer<typeof CreateStoreInvitationRequest>;

export const StaffAssignment = z.object({
  roleKey: z.string(),
  roleName: z.string(),
  scope: z.enum(["organization", "region", "franchise", "location"]),
  /** Set for store roles only. */
  locationId: Uuid.nullable(),
  locationName: z.string().nullable(),
});
export type StaffAssignment = z.infer<typeof StaffAssignment>;

export const StaffMember = z.object({
  userId: Uuid,
  email: z.string(),
  firstName: z.string().nullable(),
  lastName: z.string().nullable(),
  assignments: z.array(StaffAssignment),
  since: Timestamp,
});
export type StaffMember = z.infer<typeof StaffMember>;

export const StaffDirectory = z.object({
  members: z.array(StaffMember),
  /** Pending invitations only. */
  invitations: z.array(StaffInvitation),
});
export type StaffDirectory = z.infer<typeof StaffDirectory>;

/** An invitation waiting for the signed-in person (matched on their confirmed email). */
export const MyStaffInvitation = z.object({
  id: Uuid,
  organizationId: Uuid,
  organizationName: z.string(),
  roleKey: z.string(),
  roleName: z.string(),
  locationId: Uuid.nullable(),
  locationName: z.string().nullable(),
  expiresAt: Timestamp,
});
export type MyStaffInvitation = z.infer<typeof MyStaffInvitation>;

export const MyStaffInvitations = z.object({
  /** False until the person confirms their email; nothing can be accepted before that. */
  emailVerified: z.boolean(),
  invitations: z.array(MyStaffInvitation),
});
export type MyStaffInvitations = z.infer<typeof MyStaffInvitations>;
