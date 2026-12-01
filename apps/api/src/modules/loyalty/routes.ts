import type { FastifyInstance } from "fastify";
import { v1 } from "@togiva/api-contracts";
import type { Database, Queryable } from "@togiva/database";
import { registerRoute } from "../../http/register.js";
import { createDeal, createReward, getProgramSettings, listDealCatalog, listRewardCatalog, updateDeal, updateProgramSettings, updateReward } from "./admin.js";
import { decideAdjustment, listAdjustments, requestAdjustment } from "./adjustments.js";
import { getWallet, listActivity, listRewards } from "./customer.js";
import { listDeals } from "./deals.js";
import { getStoreMember, listStoreActivity, requestMissingPoints } from "./store.js";
import { addOrderItem, applyOrderItem, getCheckoutOrder, getMemberOrder, listRedemptions, removeOrderItem } from "./order.js";

/*
 * Loyalty routes. Authorization (customer membership, staff permission at the
 * location or organization) is enforced by registerRoute from the contract;
 * the services then scope every query to the caller. Reads and writes run as
 * the service role because the ledger, balances and redemptions are written
 * only by the loyalty engine.
 */
export function loyaltyRoutes(app: FastifyInstance, db: Database): void {
  const svc = <T>(ctx: { userId: string | null; requestId: string }, fn: (tx: Queryable) => Promise<T>) => db.asService(ctx, fn);

  registerRoute(app, db, v1.getWallet, ({ ctx, params }) => svc(ctx, (tx) => getWallet(tx, ctx.userId!, params.organizationId)));
  registerRoute(app, db, v1.listActivity, ({ ctx, params, query }) => svc(ctx, (tx) => listActivity(tx, ctx.userId!, params.organizationId, query)));
  registerRoute(app, db, v1.listRewards, ({ ctx, params, query }) => svc(ctx, (tx) => listRewards(tx, ctx.userId!, params.organizationId, query)));

  registerRoute(app, db, v1.listDeals, ({ ctx, params, query }) => svc(ctx, (tx) => listDeals(tx, ctx.userId!, params.organizationId, query)));
  registerRoute(app, db, v1.getMyOrder, ({ ctx, params }) => svc(ctx, (tx) => getMemberOrder(tx, ctx.userId!, params.organizationId)));
  registerRoute(app, db, v1.addOrderItem, async ({ ctx, params, body, setStatus }) => {
    const { created, item } = await svc(ctx, (tx) => addOrderItem(tx, ctx.userId!, params.organizationId, body));
    if (!created) setStatus(200);
    return item;
  });
  registerRoute(app, db, v1.removeOrderItem, ({ ctx, params }) => svc(ctx, (tx) => removeOrderItem(tx, ctx.userId!, params.organizationId, params.itemId)));
  registerRoute(app, db, v1.listMyRedemptions, ({ ctx, params, query }) => svc(ctx, (tx) => listRedemptions(tx, ctx.userId!, params.organizationId, query)));

  registerRoute(app, db, v1.getCheckoutOrder, ({ ctx, params }) =>
    svc(ctx, (tx) => getCheckoutOrder(tx, ctx.userId!, params.organizationId, params.locationId, params.reservationId)));
  registerRoute(app, db, v1.applyOrderItem, ({ ctx, params }) =>
    svc(ctx, (tx) => applyOrderItem(tx, ctx.userId!, params.organizationId, params.locationId, params.reservationId, params.itemId)));

  registerRoute(app, db, v1.requestLocationAdjustment, ({ ctx, params, body }) =>
    svc(ctx, (tx) => requestAdjustment(tx, { userId: ctx.userId! }, params.organizationId, { ...body, locationId: params.locationId })));
  registerRoute(app, db, v1.getStoreMember, ({ ctx, params }) =>
    svc(ctx, (tx) => getStoreMember(tx, params.organizationId, params.locationId, params.membershipNumber)));
  registerRoute(app, db, v1.listStoreActivity, ({ ctx, params, query }) => svc(ctx, (tx) => listStoreActivity(tx, params.organizationId, params.locationId, query)));
  registerRoute(app, db, v1.requestMissingPoints, ({ ctx, params, body }) =>
    svc(ctx, (tx) => requestMissingPoints(tx, { userId: ctx.userId! }, params.organizationId, params.locationId, body)));
  registerRoute(app, db, v1.requestAdjustment, ({ ctx, params, body }) => svc(ctx, (tx) => requestAdjustment(tx, { userId: ctx.userId! }, params.organizationId, body)));
  registerRoute(app, db, v1.listAdjustments, ({ ctx, params, query }) => svc(ctx, (tx) => listAdjustments(tx, params.organizationId, query)));
  registerRoute(app, db, v1.decideAdjustment, ({ ctx, params, body }) =>
    svc(ctx, (tx) => decideAdjustment(tx, { userId: ctx.userId! }, params.organizationId, params.adjustmentId, body.decision, body.note)));

  registerRoute(app, db, v1.getProgramSettings, ({ ctx, params }) => svc(ctx, (tx) => getProgramSettings(tx, params.organizationId)));
  registerRoute(app, db, v1.updateProgramSettings, ({ ctx, params, body }) => svc(ctx, (tx) => updateProgramSettings(tx, { userId: ctx.userId! }, params.organizationId, body)));
  registerRoute(app, db, v1.listRewardCatalog, ({ ctx, params }) => svc(ctx, (tx) => listRewardCatalog(tx, params.organizationId)));
  registerRoute(app, db, v1.createReward, ({ ctx, params, body }) => svc(ctx, (tx) => createReward(tx, { userId: ctx.userId! }, params.organizationId, body)));
  registerRoute(app, db, v1.updateReward, ({ ctx, params, body }) => svc(ctx, (tx) => updateReward(tx, { userId: ctx.userId! }, params.organizationId, params.rewardId, body)));
  registerRoute(app, db, v1.listDealCatalog, ({ ctx, params }) => svc(ctx, (tx) => listDealCatalog(tx, params.organizationId)));
  registerRoute(app, db, v1.createDeal, ({ ctx, params, body }) => svc(ctx, (tx) => createDeal(tx, { userId: ctx.userId! }, params.organizationId, body)));
  registerRoute(app, db, v1.updateDeal, ({ ctx, params, body }) => svc(ctx, (tx) => updateDeal(tx, { userId: ctx.userId! }, params.organizationId, params.dealId, body)));
}
