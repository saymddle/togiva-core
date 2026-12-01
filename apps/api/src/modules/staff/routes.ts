import type { FastifyInstance } from "fastify";
import { v1 } from "@togiva/api-contracts";
import type { Database, Queryable } from "@togiva/database";
import { registerRoute } from "../../http/register.js";
import { ensureUserProfile } from "../identity/service.js";
import { acceptInvitation, createInvitation, listMyInvitations, listStaff, removeMember, removeStoreMember, revokeInvitation } from "./service.js";

/** Staff directory, invitations and removal. Permission checks come from the contracts via registerRoute. */
export function staffRoutes(app: FastifyInstance, db: Database): void {
  const svc = <T>(ctx: { userId: string | null; requestId: string }, fn: (tx: Queryable) => Promise<T>) => db.asService(ctx, fn);
  const actor = (ctx: { userId: string | null }) => ({ userId: ctx.userId! });

  registerRoute(app, db, v1.listStaff, ({ ctx, params }) => svc(ctx, (tx) => listStaff(tx, params.organizationId)));
  registerRoute(app, db, v1.createStaffInvitation, ({ ctx, params, body }) =>
    svc(ctx, (tx) => createInvitation(tx, actor(ctx), params.organizationId, body)));
  registerRoute(app, db, v1.revokeStaffInvitation, ({ ctx, params }) =>
    svc(ctx, (tx) => revokeInvitation(tx, actor(ctx), params.organizationId, params.invitationId)));
  registerRoute(app, db, v1.removeStaffMember, ({ ctx, params }) =>
    svc(ctx, (tx) => removeMember(tx, actor(ctx), params.organizationId, params.userId)));

  registerRoute(app, db, v1.listStoreStaff, ({ ctx, params }) => svc(ctx, (tx) => listStaff(tx, params.organizationId, params.locationId)));
  registerRoute(app, db, v1.createStoreInvitation, ({ ctx, params, body }) =>
    svc(ctx, (tx) => createInvitation(tx, actor(ctx), params.organizationId, { ...body, locationId: params.locationId })));
  registerRoute(app, db, v1.revokeStoreInvitation, ({ ctx, params }) =>
    svc(ctx, (tx) => revokeInvitation(tx, actor(ctx), params.organizationId, params.invitationId, params.locationId)));
  registerRoute(app, db, v1.removeStoreStaffMember, ({ ctx, params }) =>
    svc(ctx, (tx) => removeStoreMember(tx, actor(ctx), params.organizationId, params.locationId, params.userId)));

  // The invited person. Their profile is refreshed first so a just-confirmed
  // email counts.
  registerRoute(app, db, v1.listMyStaffInvitations, async ({ req, ctx }) => {
    await ensureUserProfile(db, req.identity!, ctx.requestId);
    return svc(ctx, (tx) => listMyInvitations(tx, actor(ctx)));
  });
  registerRoute(app, db, v1.acceptStaffInvitation, async ({ req, ctx, params }) => {
    await ensureUserProfile(db, req.identity!, ctx.requestId);
    return svc(ctx, (tx) => acceptInvitation(tx, actor(ctx), params.invitationId));
  });
}
