-- 0013_home_highlights: promo cards on the member app's Home screen.
--
-- Corporate staff (campaigns.manage) write short cards: a photo, a headline,
-- a line of text and an optional button. Published cards show to everyone,
-- signed in or not, in the order corporate sets, inside their optional
-- start/end window. Photos are stored here (content_images) so there is no
-- separate file store to secure; they are small (resized in the browser) and
-- served by id with long caching.

create table togiva.content_images (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references togiva.organizations(id),
  content_type text not null check (content_type in ('image/jpeg', 'image/png', 'image/webp')),
  bytes bytea not null check (octet_length(bytes) between 1 and 1572864),
  byte_size integer generated always as (octet_length(bytes)) stored,
  sha256 text not null,
  uploaded_by_user_id uuid references togiva.user_profiles(id),
  created_at timestamptz not null default now(),
  unique (organization_id, id)
);

create table togiva.home_highlights (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references togiva.organizations(id),
  headline text not null check (char_length(headline) between 1 and 80),
  body text check (body is null or char_length(body) <= 200),
  image_id uuid,
  image_alt text check (image_alt is null or char_length(image_alt) <= 160),
  -- Where the button goes: a screen in the member app, or a web page.
  cta_target text not null default 'none' check (cta_target in ('none', 'rewards', 'deals', 'stores', 'order', 'url')),
  cta_label text check (cta_label is null or char_length(cta_label) between 1 and 30),
  cta_url text check (cta_url is null or (cta_url ~ '^https://' and char_length(cta_url) <= 500)),
  sort_order integer not null default 0,
  status text not null default 'draft' check (status in ('draft', 'published', 'archived')),
  starts_at timestamptz,
  ends_at timestamptz,
  created_by_user_id uuid references togiva.user_profiles(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  foreign key (organization_id, image_id) references togiva.content_images (organization_id, id),
  check (ends_at is null or starts_at is null or ends_at > starts_at),
  check (cta_target = 'none' or cta_label is not null),
  check ((cta_target = 'url') = (cta_url is not null))
);
create trigger home_highlights_touch before update on togiva.home_highlights for each row execute function togiva.touch_updated_at();
create index home_highlights_live on togiva.home_highlights (organization_id, sort_order) where status = 'published';

-- Written and read by the API as the service role, after the route's
-- permission check (campaigns.read / campaigns.manage). Members never query
-- these tables directly.
alter table togiva.content_images enable row level security;
alter table togiva.home_highlights enable row level security;
grant select, insert, update on togiva.content_images, togiva.home_highlights to togiva_service;
