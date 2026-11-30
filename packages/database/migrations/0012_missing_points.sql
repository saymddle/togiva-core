-- 0012_missing_points: a store asks for points a member missed on a purchase.
--
-- When a member forgot to show their code, the store manager looks the member
-- up by membership number and enters the order number, the date and the
-- food-and-drink amount from the receipt. The service works out the points
-- under the program version in effect that day and files an ordinary
-- adjustment request; nothing reaches the balance until someone at corporate
-- approves it. Each order can be claimed once, and an order already linked to
-- a member at the counter cannot be claimed at all.

alter table togiva.loyalty_adjustment_requests
  add column kind text not null default 'correction' check (kind in ('correction', 'missing_purchase')),
  add column order_reference text,
  add column purchased_on date,
  add column purchase_amount_minor bigint check (purchase_amount_minor is null or purchase_amount_minor > 0),
  add constraint adjustment_requests_missing_purchase_fields check (
    kind <> 'missing_purchase'
    or (order_reference is not null and purchased_on is not null and purchase_amount_minor is not null and location_id is not null));

-- One live claim per order at a store (a rejected claim can be filed again).
create unique index adjustment_requests_one_claim_per_order
  on togiva.loyalty_adjustment_requests (organization_id, location_id, lower(order_reference))
  where kind = 'missing_purchase' and status in ('pending', 'approved', 'applied');

create index adjustment_requests_location on togiva.loyalty_adjustment_requests (location_id, created_at desc) where location_id is not null;
create index associations_location_recent on togiva.customer_transaction_associations (location_id, created_at desc);
