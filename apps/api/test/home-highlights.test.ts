import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ContentImage, HomeHighlight, HomeHighlightAdmin } from "@togiva/shared-types";
import { createHarness, type Harness } from "./harness.js";

let h: Harness;
const s = {} as Record<"org" | "other" | "admin" | "analyst" | "manager", string>;
const base = () => `/v1/organizations/${s.org}/home-highlights`;
// Smallest valid PNG (1x1, transparent).
const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";

beforeAll(async () => {
  h = await createHarness();
  s.org = await h.fixtures.organization({ slug: "highlights-org" });
  s.other = await h.fixtures.organization({ slug: "highlights-other" });
  const store = await h.fixtures.location(s.org, { name: "Store One" });
  s.admin = await h.fixtures.user();
  await h.fixtures.orgMember(s.org, s.admin, "corporate_admin");
  s.analyst = await h.fixtures.user();
  await h.fixtures.orgMember(s.org, s.analyst, "corporate_analyst");
  s.manager = await h.fixtures.user();
  await h.fixtures.locationStaff(s.org, store, s.manager, "general_manager");
});
afterAll(async () => h?.close());

describe("Home highlights", () => {
  it("only corporate with campaigns.manage can write; analysts can read the catalog", async () => {
    const card = { headline: "New: Hot Cheetos Dog", status: "published" };
    expect((await h.call(null, "POST", base(), card)).status).toBe(401);
    expect((await h.call(s.manager, "POST", base(), card)).status).toBe(403);
    expect((await h.call(s.analyst, "POST", base(), card)).status).toBe(403);
    expect((await h.call(s.manager, "GET", `${base()}/catalog`)).status).toBe(403);
    expect((await h.call(s.analyst, "GET", `${base()}/catalog`)).status).toBe(200);
  });

  it("shows published cards inside their dates, in corporate's order, to anyone", async () => {
    const mk = async (body: object) => {
      const r = await h.call(s.admin, "POST", base(), body);
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      return HomeHighlightAdmin.parse(r.body);
    };
    const a = await mk({ headline: "Spicy Dog is back", body: "This week only", status: "published", buttonTarget: "rewards", buttonLabel: "See rewards" });
    const b = await mk({ headline: "Store opening", status: "published", buttonTarget: "url", buttonLabel: "Read more", buttonUrl: "https://example.test/news" });
    await mk({ headline: "Draft idea" });
    await mk({ headline: "Future", status: "published", startsAt: new Date(Date.now() + 86_400_000).toISOString() });
    await mk({ headline: "Over", status: "published", endsAt: new Date(Date.now() - 1000).toISOString() });
    expect(a.live).toBe(true);
    expect(a.sortOrder).toBeLessThan(b.sortOrder);

    const live = await h.call(null, "GET", base());
    expect(live.status).toBe(200);
    const items = live.body.items.map((x: unknown) => HomeHighlight.parse(x));
    expect(items.map((x: HomeHighlight) => x.headline)).toEqual(["Spicy Dog is back", "Store opening"]);
    expect(items[0].button).toEqual({ label: "See rewards", target: "rewards", url: null });
    expect(items[1].button).toEqual({ label: "Read more", target: "url", url: "https://example.test/news" });

    const re = await h.call(s.admin, "PUT", `${base()}/order`, { ids: [b.id] });
    expect(re.status, JSON.stringify(re.body)).toBe(200);
    expect((await h.call(null, "GET", base())).body.items.map((x: HomeHighlight) => x.headline)).toEqual(["Store opening", "Spicy Dog is back"]);

    const hidden = await h.call(s.admin, "PATCH", `${base()}/${b.id}`, { status: "archived" });
    expect(HomeHighlightAdmin.parse(hidden.body)).toMatchObject({ status: "archived", live: false });
    expect((await h.call(null, "GET", base())).body.items.map((x: HomeHighlight) => x.headline)).toEqual(["Spicy Dog is back"]);
    // Another organization's list is separate.
    expect((await h.call(null, "GET", `/v1/organizations/${s.other}/home-highlights`)).body.items).toEqual([]);
  });

  it("rejects incomplete buttons and bad links", async () => {
    expect((await h.call(s.admin, "POST", base(), { headline: "X", buttonTarget: "deals" })).status).toBe(400);
    expect((await h.call(s.admin, "POST", base(), { headline: "X", buttonTarget: "url", buttonLabel: "Go", buttonUrl: "http://plain.test" })).status).toBe(400);
    const c = HomeHighlightAdmin.parse((await h.call(s.admin, "POST", base(), { headline: "Y" })).body);
    expect((await h.call(s.admin, "PATCH", `${base()}/${c.id}`, { buttonTarget: "url" })).status).toBe(400);
    const r = await h.call(s.admin, "PATCH", `${base()}/${c.id}`, { startsAt: "2027-01-02T00:00:00Z", endsAt: "2027-01-01T00:00:00Z" });
    expect(r.status).toBe(400);
  });

  it("stores photos and serves them publicly with long caching", async () => {
    const up = await h.call(s.admin, "POST", `/v1/organizations/${s.org}/content-images`, { contentType: "image/png", dataBase64: PNG });
    expect(up.status, JSON.stringify(up.body)).toBe(201);
    const img = ContentImage.parse(up.body);
    // Not a PNG.
    expect((await h.call(s.admin, "POST", `/v1/organizations/${s.org}/content-images`, { contentType: "image/png", dataBase64: Buffer.from("hello").toString("base64") })).status).toBe(400);
    expect((await h.call(s.manager, "POST", `/v1/organizations/${s.org}/content-images`, { contentType: "image/png", dataBase64: PNG })).status).toBe(403);

    const res = await h.app.inject({ method: "GET", url: img.path });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("image/png");
    expect(res.headers["cache-control"]).toContain("immutable");
    expect(res.rawPayload.equals(Buffer.from(PNG, "base64"))).toBe(true);
    // The id is scoped to its organization.
    expect((await h.app.inject({ method: "GET", url: `/v1/organizations/${s.other}/content-images/${img.id}` })).statusCode).toBe(404);

    const card = await h.call(s.admin, "POST", `/v1/organizations/${s.org}/home-highlights`, { headline: "With photo", imageId: img.id, imageAlt: "A corn dog", status: "published" });
    expect(HomeHighlightAdmin.parse(card.body).imagePath).toBe(img.path);
    // A photo from another organization cannot be attached.
    const foreign = await h.call(s.admin, "POST", `/v1/organizations/${s.org}/home-highlights`, { headline: "Bad", imageId: "00000000-0000-4000-8000-000000000000" });
    expect(foreign.status).toBe(400);
  });
});
