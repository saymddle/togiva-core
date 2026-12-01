import type { FastifyInstance } from "fastify";
import { v1 } from "@togiva/api-contracts";
import type { Database, Queryable } from "@togiva/database";
import { registerRoute } from "../../http/register.js";
import { createDemoSale, getDemoRegister, getLocationRegister, listDemoSales, refundDemoSale, setDemoRegister } from "./demo-register.js";

/*
 * POS routes. Today: which register a store links against, and the demo
 * register that stands in until a real POS adapter is connected. Permission
 * checks come from the contracts via registerRoute.
 */
export function posRoutes(app: FastifyInstance, db: Database): void {
  const svc = <T>(ctx: { userId: string | null; requestId: string }, fn: (tx: Queryable) => Promise<T>) => db.asService(ctx, fn);

  registerRoute(app, db, v1.getLocationRegister, ({ ctx, params }) => svc(ctx, (tx) => getLocationRegister(tx, params.organizationId, params.locationId)));
  registerRoute(app, db, v1.listDemoSales, ({ ctx, params }) => svc(ctx, (tx) => listDemoSales(tx, params.organizationId, params.locationId)));
  registerRoute(app, db, v1.createDemoSale, ({ ctx, params, body }) =>
    svc(ctx, (tx) => createDemoSale(tx, { userId: ctx.userId! }, params.organizationId, params.locationId, body)));
  registerRoute(app, db, v1.refundDemoSale, ({ ctx, params }) =>
    svc(ctx, (tx) => refundDemoSale(tx, { userId: ctx.userId! }, params.organizationId, params.locationId, params.saleId)));
  registerRoute(app, db, v1.getDemoRegister, ({ ctx, params }) => svc(ctx, (tx) => getDemoRegister(tx, params.organizationId)));
  registerRoute(app, db, v1.setDemoRegister, ({ ctx, params, body }) => svc(ctx, (tx) => setDemoRegister(tx, { userId: ctx.userId! }, params.organizationId, body.enabled)));
}
