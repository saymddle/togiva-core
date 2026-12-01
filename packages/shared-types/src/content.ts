import { z } from "zod";

/*
 * Home highlights: promo cards on the member app's Home screen (product
 * launches, seasonal items, store openings). Written by corporate.
 */

/** Where a card's button leads: a member-app screen, or a web page. */
export const HighlightTarget = z.enum(["none", "rewards", "deals", "stores", "order", "url"]);
export type HighlightTarget = z.infer<typeof HighlightTarget>;
export const HighlightStatus = z.enum(["draft", "published", "archived"]);
export type HighlightStatus = z.infer<typeof HighlightStatus>;

const HttpsUrl = z.string().trim().max(500).regex(/^https:\/\/\S+$/, "Use a full https:// link");

export const HighlightButton = z.object({ label: z.string(), target: HighlightTarget, url: z.string().nullable() });
export type HighlightButton = z.infer<typeof HighlightButton>;

/** A live card as the member app shows it. */
export const HomeHighlight = z.object({
  id: z.uuid(),
  headline: z.string(),
  body: z.string().nullable(),
  /** API path of the photo (GET, public, cacheable); null for a text-only card. */
  imagePath: z.string().nullable(),
  imageAlt: z.string().nullable(),
  button: HighlightButton.nullable(),
});
export type HomeHighlight = z.infer<typeof HomeHighlight>;

/** A card as corporate edits it, any status. */
export const HomeHighlightAdmin = z.object({
  id: z.uuid(),
  headline: z.string(),
  body: z.string().nullable(),
  imageId: z.uuid().nullable(),
  imagePath: z.string().nullable(),
  imageAlt: z.string().nullable(),
  buttonTarget: HighlightTarget,
  buttonLabel: z.string().nullable(),
  buttonUrl: z.string().nullable(),
  status: HighlightStatus,
  startsAt: z.iso.datetime({ offset: true }).nullable(),
  endsAt: z.iso.datetime({ offset: true }).nullable(),
  sortOrder: z.number().int(),
  /** True when members see it right now (published and inside its dates). */
  live: z.boolean(),
  updatedAt: z.iso.datetime({ offset: true }),
});
export type HomeHighlightAdmin = z.infer<typeof HomeHighlightAdmin>;

const HighlightFields = z.object({
  headline: z.string().trim().min(1).max(80),
  body: z.string().trim().max(200).nullable(),
  imageId: z.uuid().nullable(),
  imageAlt: z.string().trim().max(160).nullable(),
  buttonTarget: HighlightTarget,
  buttonLabel: z.string().trim().min(1).max(30).nullable(),
  buttonUrl: HttpsUrl.nullable(),
  status: HighlightStatus,
  startsAt: z.iso.datetime({ offset: true }).nullable(),
  endsAt: z.iso.datetime({ offset: true }).nullable(),
});
export type HighlightFields = z.infer<typeof HighlightFields>;

/** Problems with a full set of card fields; empty when it can be saved. */
export function highlightProblems(h: HighlightFields): string[] {
  const out: string[] = [];
  if (h.buttonTarget !== "none" && !h.buttonLabel) out.push("A button needs a label");
  if (h.buttonTarget === "url" && !h.buttonUrl) out.push("A web-link button needs a link");
  if (h.startsAt && h.endsAt && Date.parse(h.endsAt) <= Date.parse(h.startsAt)) out.push("The end date must be after the start date");
  return out;
}

export const HomeHighlightInput = HighlightFields.extend({
  body: HighlightFields.shape.body.default(null),
  imageId: HighlightFields.shape.imageId.default(null),
  imageAlt: HighlightFields.shape.imageAlt.default(null),
  buttonTarget: HighlightTarget.default("none"),
  buttonLabel: HighlightFields.shape.buttonLabel.default(null),
  buttonUrl: HighlightFields.shape.buttonUrl.default(null),
  status: HighlightStatus.default("draft"),
  startsAt: HighlightFields.shape.startsAt.default(null),
  endsAt: HighlightFields.shape.endsAt.default(null),
}).superRefine((h, ctx) => {
  for (const message of highlightProblems(h)) ctx.addIssue({ code: "custom", message });
});
export type HomeHighlightInput = z.input<typeof HomeHighlightInput>;
export const HomeHighlightPatch = HighlightFields.partial();
export type HomeHighlightPatch = z.infer<typeof HomeHighlightPatch>;

export const ReorderHighlightsRequest = z.object({ ids: z.array(z.uuid()).min(1).max(200) });

/** Photo upload: base64 of a JPEG, PNG or WebP, at most 1.5 MB decoded. */
export const MAX_CONTENT_IMAGE_BYTES = 1_572_864;
export const ContentImageUpload = z.object({
  contentType: z.enum(["image/jpeg", "image/png", "image/webp"]),
  dataBase64: z.string().min(4).max(Math.ceil(MAX_CONTENT_IMAGE_BYTES / 3) * 4 + 4).regex(/^[A-Za-z0-9+/]+={0,2}$/),
});
export type ContentImageUpload = z.infer<typeof ContentImageUpload>;
export const ContentImage = z.object({ id: z.uuid(), path: z.string(), contentType: z.string(), byteSize: z.number().int() });
export type ContentImage = z.infer<typeof ContentImage>;
