import { createHash } from "node:crypto";
import type { Queryable } from "@togiva/database";
import {
  highlightProblems,
  type ContentImage,
  type ContentImageUpload,
  type HighlightFields,
  type HomeHighlight,
  type HomeHighlightAdmin,
  type HomeHighlightInput,
  type HomeHighlightPatch,
} from "@togiva/shared-types";
import { AppError } from "../../errors.js";

/*
 * Home highlights: promo cards on the member app's Home screen. Corporate
 * writes them (campaigns.manage); everyone sees the published ones inside
 * their dates. Every change is audited.
 */

const MAX_LIVE = 8;

interface Row {
  id: string; headline: string; body: string | null; image_id: string | null; image_alt: string | null;
  cta_target: HomeHighlightAdmin["buttonTarget"]; cta_label: string | null; cta_url: string | null;
  sort_order: number; status: HomeHighlightAdmin["status"]; starts_at: Date | null; ends_at: Date | null; updated_at: Date; live: boolean;
}

const SELECT = `select h.*, (h.status = 'published' and (h.starts_at is null or h.starts_at <= now()) and (h.ends_at is null or h.ends_at > now())) as live
  from togiva.home_highlights h`;

export const imagePath = (organizationId: string, imageId: string) => `/v1/organizations/${organizationId}/content-images/${imageId}`;

const audit = (tx: Queryable, organizationId: string, action: string, id: string, details: object) =>
  tx.query("select togiva.write_audit($1, $2, 'home_highlight', $3, $4, null)", [organizationId, action, id, JSON.stringify(details)]);

function toAdmin(organizationId: string, r: Row): HomeHighlightAdmin {
  return {
    id: r.id, headline: r.headline, body: r.body, imageId: r.image_id, imagePath: r.image_id ? imagePath(organizationId, r.image_id) : null,
    imageAlt: r.image_alt, buttonTarget: r.cta_target, buttonLabel: r.cta_label, buttonUrl: r.cta_url, status: r.status,
    startsAt: r.starts_at?.toISOString() ?? null, endsAt: r.ends_at?.toISOString() ?? null, sortOrder: r.sort_order, live: r.live,
    updatedAt: r.updated_at.toISOString(),
  };
}

async function assertOrganization(tx: Queryable, organizationId: string) {
  const r = await tx.query("select 1 from togiva.organizations where id = $1 and status = 'active'", [organizationId]);
  if (!r.rowCount) throw new AppError("not_found", "Organization not found");
}

/** Live cards for the member app, first to last. */
export async function listHomeHighlights(tx: Queryable, organizationId: string): Promise<{ items: HomeHighlight[] }> {
  await assertOrganization(tx, organizationId);
  const r = await tx.query<Row>(`select * from (${SELECT} where h.organization_id = $1) x where live order by sort_order, updated_at desc limit ${MAX_LIVE}`, [organizationId]);
  return {
    items: r.rows.map((h) => ({
      id: h.id, headline: h.headline, body: h.body, imagePath: h.image_id ? imagePath(organizationId, h.image_id) : null, imageAlt: h.image_alt,
      button: h.cta_target === "none" ? null : { label: h.cta_label!, target: h.cta_target, url: h.cta_url },
    })),
  };
}

export async function listHomeHighlightCatalog(tx: Queryable, organizationId: string): Promise<{ items: HomeHighlightAdmin[] }> {
  const r = await tx.query<Row>(`${SELECT} where h.organization_id = $1 order by h.status = 'archived', h.sort_order, h.created_at`, [organizationId]);
  return { items: r.rows.map((h) => toAdmin(organizationId, h)) };
}

async function byId(tx: Queryable, organizationId: string, id: string, lock = false): Promise<Row> {
  const r = await tx.query<Row>(`${SELECT} where h.organization_id = $1 and h.id = $2${lock ? " for update of h" : ""}`, [organizationId, id]);
  if (!r.rows[0]) throw new AppError("not_found", "Highlight not found");
  return r.rows[0];
}

async function write(tx: Queryable, organizationId: string, id: string, f: HighlightFields) {
  const problems = highlightProblems(f);
  if (problems.length) throw new AppError("validation_failed", problems.join("; "));
  if (f.imageId) {
    const img = await tx.query("select 1 from togiva.content_images where organization_id = $1 and id = $2", [organizationId, f.imageId]);
    if (!img.rowCount) throw new AppError("validation_failed", "That photo was not found; upload it again");
  }
  const noButton = f.buttonTarget === "none";
  await tx.query(
    `update togiva.home_highlights set headline = $3, body = $4, image_id = $5, image_alt = $6, cta_target = $7, cta_label = $8, cta_url = $9,
       status = $10, starts_at = $11, ends_at = $12 where organization_id = $1 and id = $2`,
    [organizationId, id, f.headline, f.body || null, f.imageId, f.imageId ? f.imageAlt || null : null, f.buttonTarget,
      noButton ? null : f.buttonLabel, f.buttonTarget === "url" ? f.buttonUrl : null, f.status, f.startsAt, f.endsAt],
  );
}

export async function createHomeHighlight(tx: Queryable, ctx: { userId: string }, organizationId: string, input: HomeHighlightInput): Promise<HomeHighlightAdmin> {
  const f = input as HighlightFields;
  const id = (await tx.query<{ id: string }>(
    `insert into togiva.home_highlights (organization_id, headline, sort_order, created_by_user_id)
     values ($1, $2, coalesce((select max(sort_order) + 1 from togiva.home_highlights where organization_id = $1), 0), $3) returning id`,
    [organizationId, f.headline, ctx.userId])).rows[0]!.id;
  await write(tx, organizationId, id, f);
  await audit(tx, organizationId, "content.highlight_created", id, { headline: f.headline, status: f.status });
  return toAdmin(organizationId, await byId(tx, organizationId, id));
}

export async function updateHomeHighlight(tx: Queryable, organizationId: string, id: string, patch: HomeHighlightPatch): Promise<HomeHighlightAdmin> {
  const cur = toAdmin(organizationId, await byId(tx, organizationId, id, true));
  const merged: HighlightFields = {
    headline: cur.headline, body: cur.body, imageId: cur.imageId, imageAlt: cur.imageAlt, buttonTarget: cur.buttonTarget, buttonLabel: cur.buttonLabel,
    buttonUrl: cur.buttonUrl, status: cur.status, startsAt: cur.startsAt, endsAt: cur.endsAt, ...patch,
  };
  await write(tx, organizationId, id, merged);
  await audit(tx, organizationId, "content.highlight_updated", id, { changes: patch });
  return toAdmin(organizationId, await byId(tx, organizationId, id));
}

export async function reorderHomeHighlights(tx: Queryable, organizationId: string, ids: string[]): Promise<{ items: HomeHighlightAdmin[] }> {
  if (new Set(ids).size !== ids.length) throw new AppError("validation_failed", "Each card can appear once");
  const found = await tx.query<{ id: string }>("select id from togiva.home_highlights where organization_id = $1 and id = any($2::uuid[])", [organizationId, ids]);
  if (found.rowCount !== ids.length) throw new AppError("validation_failed", "Unknown highlight in the list");
  // Listed cards first, in the given order; the rest keep their relative order after them.
  await tx.query(
    `with listed as (select id, ord from unnest($2::uuid[]) with ordinality as t(id, ord)),
          ranked as (select h.id, row_number() over (order by l.ord nulls last, h.sort_order, h.created_at) - 1 as pos
                       from togiva.home_highlights h left join listed l on l.id = h.id where h.organization_id = $1)
     update togiva.home_highlights h set sort_order = ranked.pos from ranked where h.id = ranked.id and h.sort_order <> ranked.pos`,
    [organizationId, ids],
  );
  await tx.query("select togiva.write_audit($1::uuid, 'content.highlights_reordered', 'organization', $1::text, $2::jsonb, null)", [organizationId, JSON.stringify({ ids })]);
  return listHomeHighlightCatalog(tx, organizationId);
}

const SIGNATURES: Record<ContentImageUpload["contentType"], (b: Buffer) => boolean> = {
  "image/jpeg": (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
  "image/png": (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])),
  "image/webp": (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP",
};

export async function uploadContentImage(tx: Queryable, ctx: { userId: string }, organizationId: string, input: ContentImageUpload): Promise<ContentImage> {
  const bytes = Buffer.from(input.dataBase64, "base64");
  if (bytes.length === 0 || bytes.length > 1_572_864) throw new AppError("validation_failed", "Photos must be at most 1.5 MB");
  if (!SIGNATURES[input.contentType](bytes)) throw new AppError("validation_failed", "That file is not a JPEG, PNG or WebP photo");
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const r = await tx.query<{ id: string }>(
    "insert into togiva.content_images (organization_id, content_type, bytes, sha256, uploaded_by_user_id) values ($1, $2, $3, $4, $5) returning id",
    [organizationId, input.contentType, bytes, sha256, ctx.userId]);
  const id = r.rows[0]!.id;
  return { id, path: imagePath(organizationId, id), contentType: input.contentType, byteSize: bytes.length };
}

export async function getContentImage(tx: Queryable, organizationId: string, imageId: string) {
  const r = await tx.query<{ content_type: string; bytes: Buffer; sha256: string }>(
    "select content_type, bytes, sha256 from togiva.content_images where organization_id = $1 and id = $2", [organizationId, imageId]);
  if (!r.rows[0]) throw new AppError("not_found", "Photo not found");
  return r.rows[0];
}
