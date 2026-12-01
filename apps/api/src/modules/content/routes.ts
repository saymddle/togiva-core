import type { FastifyInstance } from "fastify";
import { v1 } from "@togiva/api-contracts";
import type { Database, Queryable } from "@togiva/database";
import { registerRoute } from "../../http/register.js";
import {
  createHomeHighlight, getContentImage, listHomeHighlightCatalog, listHomeHighlights, reorderHomeHighlights, updateHomeHighlight, uploadContentImage,
} from "./highlights.js";

/*
 * Content routes (Home highlights and their photos). Permission checks come
 * from the contracts via registerRoute; services run as the service role and
 * scope every query to the organization in the path.
 */
export function contentRoutes(app: FastifyInstance, db: Database): void {
  const svc = <T>(ctx: { userId: string | null; requestId: string }, fn: (tx: Queryable) => Promise<T>) => db.asService(ctx, fn);

  registerRoute(app, db, v1.listHomeHighlights, async ({ ctx, params, reply }) => {
    reply.header("cache-control", "public, max-age=60");
    return svc(ctx, (tx) => listHomeHighlights(tx, params.organizationId));
  });
  registerRoute(app, db, v1.listHomeHighlightCatalog, ({ ctx, params }) => svc(ctx, (tx) => listHomeHighlightCatalog(tx, params.organizationId)));
  registerRoute(app, db, v1.createHomeHighlight, ({ ctx, params, body }) => svc(ctx, (tx) => createHomeHighlight(tx, { userId: ctx.userId! }, params.organizationId, body)));
  registerRoute(app, db, v1.updateHomeHighlight, ({ ctx, params, body }) => svc(ctx, (tx) => updateHomeHighlight(tx, params.organizationId, params.highlightId, body)));
  registerRoute(app, db, v1.reorderHomeHighlights, ({ ctx, params, body }) => svc(ctx, (tx) => reorderHomeHighlights(tx, params.organizationId, body.ids)));
  registerRoute(app, db, v1.uploadContentImage, ({ ctx, params, body }) => svc(ctx, (tx) => uploadContentImage(tx, { userId: ctx.userId! }, params.organizationId, body)));
  registerRoute(app, db, v1.getContentImage, async ({ ctx, params, reply }) => {
    const img = await svc(ctx, (tx) => getContentImage(tx, params.organizationId, params.imageId));
    // Photos never change under an id, so they can be cached for good.
    reply.status(200).header("content-type", img.content_type).header("cache-control", "public, max-age=31536000, immutable")
      .header("etag", `"${img.sha256}"`).header("x-content-type-options", "nosniff").send(img.bytes);
  });
}
