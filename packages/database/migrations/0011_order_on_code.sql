-- 0011_order_on_code: rewards and deals ride on the four-digit code.
--
-- A member adds at most one reward and one deal to their "order" in the app.
-- At the counter the cashier identifies them with the four-digit connection
-- code, sees what is held, applies it in the POS and marks it applied. There
-- is no separate redemption credential any more: the high-entropy reward
-- token is retired, so token_hash becomes optional (old rows keep theirs).
--
-- Holding a reward debits its points at once (a 'redeem' entry) so the
-- balance shown is what is really spendable; a hold that expires or is
-- removed appends a 'redeem_reversal'. Deals cost no points.

alter table togiva.reward_redemptions alter column token_hash drop not null;
alter table togiva.reward_redemptions add column applied_reservation_id uuid;
alter table togiva.reward_redemptions
  add constraint reward_redemptions_reservation_fk foreign key (organization_id, applied_reservation_id)
  references togiva.customer_connection_codes (organization_id, id);

-- One reward per order: a member holds at most one reward at a time.
-- Older token-based redemptions still 'issued' are expired first so the index can be built.
update togiva.reward_redemptions r set status = 'expired'
 where status = 'issued' and exists (
   select 1 from togiva.reward_redemptions o
    where o.loyalty_account_id = r.loyalty_account_id and o.status = 'issued' and (o.issued_at, o.id) > (r.issued_at, r.id));
create unique index reward_redemptions_one_held on togiva.reward_redemptions (loyalty_account_id) where status = 'issued';
create index reward_redemptions_hold_sweep on togiva.reward_redemptions (expires_at) where status = 'issued';

-- Deals: limited-time offers that cost no points.
create table togiva.deals (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references togiva.organizations(id),
  name text not null,
  description text,
  image_ref text,
  deal_type text not null check (deal_type in ('free_item', 'fixed_price', 'amount_off', 'percent_off')),
  amount_minor bigint check (amount_minor is null or amount_minor >= 0),
  percent_off numeric(5, 2) check (percent_off is null or (percent_off > 0 and percent_off <= 100)),
  currency char(3) check (currency is null or currency ~ '^[A-Z]{3}$'),
  min_purchase_minor bigint not null default 0 check (min_purchase_minor >= 0),
  -- all_members: anyone may use it while it runs. new_members: granted once at
  -- enrollment and usable for valid_days_after_join days.
  audience text not null default 'all_members' check (audience in ('all_members', 'new_members')),
  valid_days_after_join integer check (valid_days_after_join is null or valid_days_after_join > 0),
  per_customer_limit integer check (per_customer_limit is null or per_customer_limit > 0),
  per_customer_limit_period text check (per_customer_limit_period in ('day', 'week', 'month', 'year', 'lifetime')),
  starts_at timestamptz,
  ends_at timestamptz,
  all_participating_locations boolean not null default true,
  hold_ttl_seconds integer not null default 1800 check (hold_ttl_seconds between 60 and 86400),
  pos_discount_ref text,
  status text not null default 'draft' check (status in ('draft', 'active', 'paused', 'retired')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (organization_id, id),
  check (deal_type not in ('fixed_price', 'amount_off') or (amount_minor is not null and currency is not null)),
  check (deal_type <> 'percent_off' or percent_off is not null),
  check (audience <> 'new_members' or valid_days_after_join is not null),
  check (ends_at is null or starts_at is null or ends_at > starts_at)
);
create trigger deals_touch before update on togiva.deals for each row execute function togiva.touch_updated_at();

create table togiva.deal_location_eligibility (
  organization_id uuid not null,
  deal_id uuid not null,
  location_id uuid not null,
  primary key (deal_id, location_id),
  foreign key (organization_id, deal_id) references togiva.deals (organization_id, id) on delete cascade,
  foreign key (organization_id, location_id) references togiva.locations (organization_id, id)
);

-- A new-member deal granted to one member (the sign-up gift).
create table togiva.member_deals (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  deal_id uuid not null,
  organization_customer_id uuid not null,
  status text not null default 'available' check (status in ('available', 'used', 'expired')),
  granted_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz,
  unique (organization_id, id),
  unique (deal_id, organization_customer_id),
  foreign key (organization_id, deal_id) references togiva.deals (organization_id, id),
  foreign key (organization_id, organization_customer_id) references togiva.organization_customers (organization_id, id)
);
create index member_deals_customer on togiva.member_deals (organization_customer_id, status);

-- A deal held on a member's order, then applied by a cashier (or released).
create table togiva.deal_redemptions (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  deal_id uuid not null,
  organization_customer_id uuid not null,
  member_deal_id uuid,
  location_id uuid not null,
  status text not null default 'held' check (status in ('held', 'completed', 'released', 'expired')),
  held_at timestamptz not null default now(),
  expires_at timestamptz not null,
  completed_at timestamptz,
  completed_by uuid references togiva.user_profiles(id),
  applied_reservation_id uuid,
  idempotency_key text not null,
  unique (organization_id, id),
  unique (organization_id, idempotency_key),
  foreign key (organization_id, deal_id) references togiva.deals (organization_id, id),
  foreign key (organization_id, organization_customer_id) references togiva.organization_customers (organization_id, id),
  foreign key (organization_id, member_deal_id) references togiva.member_deals (organization_id, id),
  foreign key (organization_id, location_id) references togiva.locations (organization_id, id),
  foreign key (organization_id, applied_reservation_id) references togiva.customer_connection_codes (organization_id, id),
  check (status <> 'completed' or (completed_at is not null and completed_by is not null))
);
-- One deal per order.
create unique index deal_redemptions_one_held on togiva.deal_redemptions (organization_customer_id) where status = 'held';
create index deal_redemptions_customer on togiva.deal_redemptions (organization_customer_id, deal_id, status);
create index deal_redemptions_hold_sweep on togiva.deal_redemptions (expires_at) where status = 'held';

-- Written only by the loyalty engine (service role). No client access.
alter table togiva.deals enable row level security;
alter table togiva.deal_location_eligibility enable row level security;
alter table togiva.member_deals enable row level security;
alter table togiva.deal_redemptions enable row level security;
grant select, insert, update, delete on togiva.deals, togiva.deal_location_eligibility, togiva.member_deals, togiva.deal_redemptions to togiva_service;
